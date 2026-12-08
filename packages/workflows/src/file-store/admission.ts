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
import {
  preparedWorkflowLaunchSchema,
  type ResourceStartDisposition,
} from '../schemas/resource-start';
import { decideHostStarts, drainableStarts, usageLimitedStarts } from '../host-start-decision';
import {
  compareCodeUnits,
  type ReusableCheckout,
  type ResourceCapacityOverride,
  type IResourceStartStore,
  type ResourceStartRequestInspection,
  type QueuedResourceStartInspection,
  type UsageLimitedStart,
} from '../resource-start-store';
import { commit, readJson, readSnapshot, recoverBeforeRead } from './commit';
import { createAdmissionTransaction, documentPaths } from './admission-transaction';
import {
  createReceiptOperations,
  type AdmissionQuery,
  type AdmissionWrite,
} from './admission-receipts';

const log = createLogger('file-store.admission');

export function createFileAdmissionStore(
  root: string,
  listReusableCheckouts?: () => Promise<readonly ReusableCheckout[]>,
  resourceCapacity?: ResourceCapacityOverride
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
      return { inspection: await inspect(row), position: row.position };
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
  async function inspect(row: Request): Promise<ResourceStartRequestInspection> {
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
  return {
    // The file store keeps no install hold: it is never set, and setting it is refused.
    getInstallHold: async () => null,
    setInstallHold: async () => {
      throw new FileStoreUnsupportedError('install hold');
    },
    liftInstallHold: async () => null,
    listHeldStarts: async () => [],
    listHeldItemStarts: async () => [],
    listAllHeldItemStarts: async () => [],
    listItemStarts: async () => [],
    // The file store records no preparer process, so no preparer can be proven gone.
    listPreparingStarts: async () => [],
    // The file store keeps no items, so no refused start is any item's step.
    listRefusedStarts: async () => [],
    // The file store keeps no run limit: `assertFileStoreConfiguration` refuses the key.
    getRunLimit: async () => null,
    // Each resource drains on its own here (`drainableStarts`), so each is decided alone. The
    // file store records no time a request was queued.
    listUsageLimitedStarts: () =>
      query(async tx => {
        const resources = new Set<string>();
        for (const path of await documentPaths(root, 'requests')) {
          const row = await queueCandidate(path, requestSchema);
          // An unreadable request is reported by the reads that list it, not here.
          if ('data' in row && row.data.status === 'queued') resources.add(row.data.resource);
        }
        const held: UsageLimitedStart[] = [];
        for (const resource of resources) {
          const slot = await tx.occupancy(resource);
          const order = slot.queue.map(start => start.id);
          for (const hostId of new Set(slot.queue.map(start => start.hostId)))
            for (const start of usageLimitedStarts(
              decideHostStarts({
                hostId,
                slots: new Map([[resource, slot]]),
                order,
                room: Infinity,
              })
            ))
              held.push({ ...start, queuedAt: null });
        }
        return held;
      }),
    admitResourceStart: intent => write((tx, runs) => tx.admit(intent, runs)),
    admitPendingRun: ({ resource, capacity, launch }) =>
      write(tx => tx.admitPending(resource, capacity, preparedWorkflowLaunchSchema.parse(launch))),
    // The file store has no shared write lock for a waiter to spare, so a waiter always tries.
    pendingRunSlotFull: async () => false,
    drainResourceStarts: options =>
      write(async (tx, runs) => {
        const admitted: ResourceStartDisposition[] = [];
        for (const start of drainableStarts(await tx.occupancy(options.resource), options.hostId)) {
          const row = await tx.request(start.id);
          if (!row) throw new Error('Queued resource request missing');
          admitted.push(await tx.admitExisting(row, runs));
        }
        return admitted;
      }),
    // No start names an item here (`FileStoreUnsupportedError('items')`).
    listSkippedItemStarts: async () => [],
    readItemStartLimits: async () => ({ limits: [], countedUnder: {} }),
    getResourceStartRequest: id =>
      query(async tx => {
        const row = await tx.request(id);
        return row ? inspect(row) : null;
      }),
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
    withdrawQueuedResourceStart: id =>
      write(async tx => {
        const row = await tx.request(id);
        if (row?.status !== 'queued') return null;
        row.status = 'withdrawn';
        tx.documents[pathFor('requests', id)] = row;
        const resource = await tx.slot(row.resource);
        resource.queue = resource.queue.filter(key => key !== id);
        return { launch: row.launch };
      }),
    // Every request document is parsed when it is read, so none sits unreadable in a queue.
    listUnreadableQueuedStarts: async () => [],
    ...createReceiptOperations(root, write, query),
  };
}
