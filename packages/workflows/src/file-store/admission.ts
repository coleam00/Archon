import { tellOperator } from '@archon/paths/operator-warning';
import {
  queuedRequestSchema,
  requestSchema,
  receiptSchema,
  bindingSchema,
  slotSchema,
  pathFor,
  type Request,
} from './admission-documents';
import { join } from 'node:path';
import { z } from 'zod';
import { createLogger } from '@archon/paths/logger';
import { FileStoreUnsupportedError } from './errors';
import { ENGINE_RESOURCE_PREFIXES } from '../schemas/resource-name';
import {
  preparedWorkflowLaunchSchema,
  readResourceStartOrigin,
  startCause,
  type ResourceStartDisposition,
} from '../schemas/resource-start';
import {
  admittedStarts,
  drainableStarts,
  drainDecision,
  runHeldStarts,
  usageLimitedStarts,
  type HostStartVerdict,
} from '../host-start-decision';
import {
  compareCodeUnits,
  type ResourceSlotInspection,
  type ReusableCheckout,
  type ResourceCapacityOverride,
  type IResourceStartStore,
  type ResourceStartRequestInspection,
  type QueuedResourceStartInspection,
  type OffHostQueuedStart,
  type HoldWithdrawal,
} from '../resource-start-store';
import { commit, listRunSnapshots, readJson, readSnapshot, recoverBeforeRead } from './commit';
import type { WorkflowRun } from '../schemas/workflow-run';
import {
  createAdmissionTransaction,
  documentPaths,
  type AdmissionTransaction,
} from './admission-transaction';
import {
  createReceiptOperations,
  type AdmissionQuery,
  type AdmissionWrite,
} from './admission-receipts';
import { handedOverInputs, startKey } from '../store/stop-marks';
import { createHostDrainOperations } from './host-drains';
import {
  RUN_HOLDS_KIND,
  newRunHold,
  readRunHold,
  readRunHolds,
  runHoldOf,
  runHoldPath,
} from './run-holds';

const log = createLogger('file-store.admission');

async function inspectRequest(root: string, row: Request): Promise<ResourceStartRequestInspection> {
  return {
    id: row.id,
    resource: row.resource,
    hostId: row.hostId,
    overlap: row.overlap,
    status: row.status,
    blocker: row.blocker,
    launch: row.launch,
    runStatus: (await readSnapshot(root, row.id))?.status ?? null,
    blockerRunStatus:
      row.blocker?.kind === 'run'
        ? ((await readSnapshot(root, row.blocker.id))?.status ?? null)
        : null,
  };
}

const requestReader =
  (root: string, query: AdmissionQuery): IResourceStartStore['getResourceStartRequest'] =>
  id =>
    query(async tx => {
      const row = await tx.request(id);
      return row ? inspectRequest(root, row) : null;
    });

export type FileStartReads = Pick<
  IResourceStartStore,
  'findStart' | 'getStartReceipt' | 'getResourceStartRequest'
>;

/** The reads of a start by its id over the store as it is on disk: no lock and no recovery. */
export function fileStartReads(root: string): FileStartReads {
  const query: AdmissionQuery = call =>
    call(createAdmissionTransaction(root, undefined, async () => undefined));
  const write: AdmissionWrite = async () => {
    throw new Error('This store was opened for inspection; it writes nothing');
  };
  const { findStart, getStartReceipt } = createReceiptOperations(root, write, query);
  return { findStart, getStartReceipt, getResourceStartRequest: requestReader(root, query) };
}

export function createFileAdmissionStore(
  root: string,
  listReusableCheckouts?: () => Promise<readonly ReusableCheckout[]>,
  resourceCapacity: ResourceCapacityOverride = async () => undefined
): IResourceStartStore {
  const transaction = () =>
    createAdmissionTransaction(root, listReusableCheckouts, resourceCapacity);
  const write: AdmissionWrite = call =>
    commit(root, [], async runs => {
      const tx = transaction();
      const result = await call(tx, runs);
      return {
        result,
        changes: {
          documents: await tx.changedDocuments(),
          runs: [...runs.values()].map(run => ({
            run,
            events: tx.events.filter(event => event.workflow_run_id === run.id),
          })),
        },
      };
    });
  const query: AdmissionQuery = async call => {
    await recoverBeforeRead(root);
    return call(transaction());
  };
  const receiptOperations = createReceiptOperations(root, write, query);
  async function queueCandidate<S extends z.ZodType>(
    path: string,
    schema: S
  ): Promise<{ data: z.output<S> } | { error: Error }> {
    try {
      return { data: schema.parse(await readJson(join(root, path))) };
    } catch (error) {
      if (!(error instanceof z.ZodError || error instanceof SyntaxError)) throw error;
      return { error: new Error(`Invalid queued document '${path}'`, { cause: error }) };
    }
  }
  /**
   * Every resource a request names. A slot document does not name its resource, so the names
   * come from the requests that made the slots; an unreadable request is reported by the
   * reads that list it.
   */
  async function requestedResources(): Promise<string[]> {
    const names: string[] = [];
    for (const path of await documentPaths(root, 'requests')) {
      const row = await queueCandidate(path, requestSchema.pick({ resource: true }));
      if ('data' in row) names.push(row.data.resource);
    }
    return names;
  }
  /**
   * A slot as admission reads it: its limit, its live run holders, the paused runs waiting for
   * it and its queue in order. `runs` is every run.
   */
  async function inspectSlot(
    tx: AdmissionTransaction,
    resource: string,
    runs: readonly WorkflowRun[]
  ): Promise<ResourceSlotInspection> {
    const { queue } = await tx.live(resource);
    const { capacity, source, holders, waiters } = await tx.slotRoom(resource, runs);
    const inspectRun = (id: string): ResourceSlotInspection['holders'][number] => ({
      runId: id,
      workflowName: runs.find(run => run.id === id)?.workflow_name ?? null,
    });
    const queued: ResourceSlotInspection['queued'] = [];
    for (const id of queue) {
      const request = await tx.request(id);
      if (!request) throw new Error(`Queued resource request '${id}' is missing`);
      queued.push({
        requestId: id,
        hostId: request.hostId,
        workflowName: request.launch.run.workflow_name,
        // This store holds no items, so every start is new.
        rank: 'new',
      });
    }
    return {
      resource,
      limit: capacity,
      source,
      holders: holders.flatMap(({ kind, id }) => (kind === 'run' ? [inspectRun(id)] : [])),
      waiters: waiters.map(({ id, since }) => ({ ...inspectRun(id), since })),
      queued,
      items: null,
    };
  }
  async function receiptIdForRequest(id: string): Promise<string | undefined> {
    const schema = receiptSchema
      .pick({ id: true })
      .strip()
      .extend({
        bindings: z.array(bindingSchema.pick({ requestIds: true })),
      });
    for (const path of await documentPaths(root, 'receipts')) {
      const receipt = await queueCandidate(path, schema);
      if ('error' in receipt) {
        log.error({ document: path }, 'queued_start_receipt_invalid_attribution_unknown');
        tellOperator(`${path} cannot be read, so the starts it holds are not found.`);
        continue;
      }
      if (receipt.data.bindings.some(binding => binding.requestIds.includes(id)))
        return receipt.data.id;
    }
    return undefined;
  }
  async function inspectQueuedRequest(
    slotPath: string,
    id: string,
    resource: unknown,
    position: number
  ) {
    const path = pathFor('requests', id);
    try {
      const row = queuedRequestSchema(id, slotPath).parse(await readJson(join(root, path)));
      return { inspection: await inspectRequest(root, row), position: row.position };
    } catch (error) {
      return {
        inspection: {
          id,
          receiptId: await receiptIdForRequest(id),
          resource:
            typeof resource === 'string' && pathFor('slots', resource) === slotPath
              ? resource
              : undefined,
          error: new Error(`Invalid queued request document '${path}'`, { cause: error }),
        },
        position,
      };
    }
  }
  /**
   * What the next drain of each queued request decides. Each resource drains on its own here, so
   * each is decided as its drain decides it (`drainDecision`).
   */
  async function drainVerdicts(tx: AdmissionTransaction): Promise<HostStartVerdict[]> {
    const resources = new Set<string>();
    for (const path of await documentPaths(root, 'requests')) {
      const row = await queueCandidate(path, requestSchema);
      // An unreadable request is reported by the reads that list it, not here.
      if ('data' in row && row.data.status === 'queued') resources.add(row.data.resource);
    }
    const verdicts: HostStartVerdict[] = [];
    for (const resource of resources) {
      const slot = await tx.occupancy(resource);
      for (const hostId of new Set(slot.queue.map(start => start.hostId)))
        verdicts.push(...drainDecision(slot, hostId, resource));
    }
    return verdicts;
  }
  return {
    // The file store keeps only the engine's run holds (`run-holds.ts`): an operator's hold or
    // allow is refused, and a run hold keeps no start by its chain.
    listHolds: async () => {
      await recoverBeforeRead(root);
      const rows = await readRunHolds(root, await documentPaths(root, RUN_HOLDS_KIND));
      return { holds: rows.map(runHoldOf), allows: [] };
    },
    setHold: async () => {
      throw new FileStoreUnsupportedError('hold');
    },
    setCondition: async () => {
      throw new FileStoreUnsupportedError('hold');
    },
    listUnmetHolds: async () => [],
    liftMetHolds: async () => [],
    duePullRequests: async () => [],
    claimPullRequestRead: async () => false,
    recordPullRequestRead: async () => ({ items: [], change: null }),
    setRunHold: (runId, reason) =>
      commit(root, [], async () => {
        const existing = await readRunHold(root, runId);
        if (existing) return { result: runHoldOf(existing), changes: {} };
        const row = newRunHold(runId, reason);
        return { result: runHoldOf(row), changes: { documents: { [runHoldPath(runId)]: row } } };
      }),
    allowHold: async () => {
      throw new FileStoreUnsupportedError('hold');
    },
    withdrawHold: (target, expected) =>
      commit<HoldWithdrawal>(root, [], async () => {
        const row = target.scope === 'run' ? await readRunHold(root, target.runId) : null;
        if (!row || (expected && row.setId !== expected.setId))
          return { result: { withdrawn: null }, changes: {} };
        return {
          result: { withdrawn: 'hold', hold: runHoldOf(row), allows: [] },
          changes: { deleteDocuments: [runHoldPath(row.runId)] },
        };
      }),
    holdsKeeping: async () => [],
    listHeldStarts: async () => [],
    listStartsWithoutRun: async () => {
      throw new FileStoreUnsupportedError('a list of the starts without a run');
    },
    listHeldItemStarts: async () => [],
    listAllHeldItemStarts: async () => [],
    listItemStarts: async () => [],
    // The file store records no preparer process, so no preparer can be proven gone.
    listPreparingStarts: async () => [],
    // The file store keeps no items, so no refused start is any item's step.
    listRefusedStarts: async () => [],
    listRefusedStartMarks: async () => [],
    readStartRecords: async starts => {
      const wanted = new Set(starts.map(startKey));
      const ids = [...new Set(starts.map(({ receiptId }) => receiptId))];
      const receipts = await Promise.all(ids.map(id => receiptOperations.getStartReceipt(id)));
      return receipts.flatMap(receipt =>
        receipt === null
          ? []
          : receipt.bindings
              .filter(binding => wanted.has(startKey(binding)))
              .map(({ receiptId, bindingId, startId, intent, refusal = null }) => {
                const cause = startCause(receipt);
                return {
                  receiptId,
                  bindingId,
                  startId,
                  workflow: intent?.launch.workflowName ?? null,
                  itemKey: null,
                  cause,
                  inputs: intent && handedOverInputs(cause, intent),
                  refusal,
                };
              })
      );
    },
    // It lists no refused start, so nothing would read what a caller is owed.
    recordAnswerOwed: async () => undefined,
    refusedStartStanding: async () => null,
    // The lists of this store hold no failure back.
    readRunRepair: async () => null,
    // Nor does this store end a failure for a later run of the same work.
    readFailureCarrier: async () => null,
    countItemStartReceipts: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    acceptStartReceiptIfUnmoved: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    // Nor what an attention rule was told, so no such rule starts anything here.
    readAttentionRule: async () => null,
    saveAttentionRule: async () => {
      throw new FileStoreUnsupportedError('attention rules');
    },
    acceptAttentionStart: async () => {
      throw new FileStoreUnsupportedError('attention rules');
    },
    // Nor start limits, so no start is refused at one for an operator to grant past.
    acceptGrantedRetry: async () => {
      throw new FileStoreUnsupportedError('start grant');
    },
    // The file store keeps no run limit: `assertFileStoreConfiguration` refuses the key.
    getRunLimit: async () => null,
    // The file store records no time a request was queued.
    listUsageLimitedStarts: () =>
      query(async tx =>
        usageLimitedStarts(await drainVerdicts(tx)).map(start => ({ ...start, queuedAt: null }))
      ),
    // No item, so no items limit: `assertFileStoreConfiguration` refuses the key.
    listItemsLimitedStarts: async () => [],
    listRunHeldStarts: () => query(async tx => runHeldStarts(await drainVerdicts(tx))),
    listDrainableStarts: () =>
      query(async tx => admittedStarts(await drainVerdicts(tx)).map(start => start.id)),
    admitResourceStart: intent => write((tx, runs) => tx.admit(intent, runs)),
    admitPendingRun: ({ resource, capacity, launch }) =>
      write(tx => tx.admitPending(resource, capacity, preparedWorkflowLaunchSchema.parse(launch))),
    // The file store has no shared write lock for a waiter to spare, so a waiter always tries.
    pendingRunSlotFull: async () => false,
    drainResourceStarts: options =>
      write(async (tx, runs) => {
        const admitted: ResourceStartDisposition[] = [];
        const slot = await tx.occupancy(options.resource);
        for (const start of drainableStarts(slot, options.hostId, options.only)) {
          const row = await tx.request(start.id);
          if (!row) throw new Error('Queued resource request missing');
          admitted.push(await tx.admitExisting(row, runs));
        }
        return admitted;
      }),
    // No start names an item here (`FileStoreUnsupportedError('items')`).
    listSkippedItemStarts: async () => [],
    listWithdrawnItemStarts: async () => [],
    refusedMessagesUpTo: async () => null,
    keptMessage: async () => null,
    readItemStartLimits: async () => ({ limits: [], countedUnder: {} }),
    getResourceStartRequest: requestReader(root, query),
    // The file store refuses items, so no start on it names one.
    listQueuedItemStarts: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    listQueuedResourceStartsForHost: hostId =>
      query(async () => {
        const queued: { inspection: QueuedResourceStartInspection; position: number }[] = [];
        for (const path of await documentPaths(root, 'slots')) {
          const slot = await queueCandidate(path, slotSchema(path).pick({ queue: true }));
          if ('error' in slot) {
            queued.push({ inspection: { id: path, error: slot.error }, position: 0 });
            continue;
          }
          for (const [position, id] of slot.data.queue.entries()) {
            const envelope = await queueCandidate(
              pathFor('requests', id),
              requestSchema.pick({ hostId: true }).extend({ resource: z.unknown().optional() })
            );
            if ('error' in envelope) {
              queued.push({ inspection: { id, error: envelope.error }, position });
              continue;
            }
            if (envelope.data.hostId !== hostId) continue;
            queued.push(await inspectQueuedRequest(path, id, envelope.data.resource, position));
          }
        }
        queued.sort(
          (a, b) =>
            compareCodeUnits(a.inspection.resource ?? '', b.inspection.resource ?? '') ||
            a.position - b.position
        );
        return queued.map(row => row.inspection);
      }),
    listResourceSlots: ({ resources } = {}) =>
      query(async tx => {
        const names = [...new Set(resources ?? (await requestedResources()))];
        const runs = await listRunSnapshots(root);
        const slots: ResourceSlotInspection[] = [];
        for (const resource of names.sort(compareCodeUnits))
          if (
            !ENGINE_RESOURCE_PREFIXES.some(prefix => resource.startsWith(prefix)) &&
            (await tx.read(pathFor('slots', resource), z.unknown())) !== null
          )
            slots.push(await inspectSlot(tx, resource, runs));
        return slots;
      }),
    withdrawQueuedResourceStart: id =>
      write(async tx => {
        const row = await tx.request(id);
        if (!row) return null;
        if (row.status !== 'queued')
          return {
            status: row.status,
            origin: readResourceStartOrigin(row.launch.run.metadata) ?? null,
          };
        row.status = 'withdrawn';
        tx.documents[pathFor('requests', id)] = row;
        const resource = await tx.slot(row.resource);
        resource.queue = resource.queue.filter(key => key !== id);
        return { launch: row.launch };
      }),
    // Every request document is parsed when it is read, so none sits unreadable in a queue.
    listUnreadableQueuedStarts: async () => [],
    // The file store records no time a request was queued; its position orders the queue.
    listQueuedStartsOffHosts: hostIds =>
      query(async () => {
        const off: (OffHostQueuedStart & { position: number })[] = [];
        for (const path of await documentPaths(root, 'requests')) {
          const row = await queueCandidate(path, requestSchema);
          // An unreadable request is reported by the reads that list it, not here.
          if (!('data' in row) || row.data.status !== 'queued') continue;
          const { id, resource, hostId, blocker, position } = row.data;
          if (hostIds.includes(hostId)) continue;
          const blockerRunId = blocker?.kind === 'run' ? blocker.id : null;
          off.push({
            requestId: id,
            resource,
            hostId,
            itemId: null,
            queuedAt: null,
            blockerRunId,
            position,
          });
        }
        return off
          .sort((a, b) => a.position - b.position)
          .map(({ position: _position, ...start }) => start);
      }),
    ...receiptOperations,
    ...createHostDrainOperations(root, write, query),
  };
}
