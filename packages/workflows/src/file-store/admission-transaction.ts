import { tellOperator } from '@archon/paths/operator-warning';
import { skippedFireNotice } from '../skipped-fire-notice';
import { WORKFLOW_NOTICE_LIMITS } from '../workflow-notice';
import type { WorkflowEventRow } from '../schemas/workflow-event';
import {
  slotMembershipSchema,
  hasReadableSlotMembership,
  slotSchema,
  requestSchema,
  queuedRequestSchema,
  requestEnvelopeSchema,
  readReceiptDocument,
  pathFor,
  type ReceiptDocument,
  type StoredReceipt,
  type Request,
  type Slot,
  type Receipt,
  type Binding,
} from './admission-documents';
import { onePath } from '../checkout-keys';
import { holdsCheckout, sharesCheckout } from '../checkout-rule';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { createLogger } from '@archon/paths/logger';
import { isOwnerProvablyGone } from '@archon/paths/process-owner';
import {
  isResumableRunStatus,
  isTerminalRunStatus,
  type WorkflowRun,
} from '../schemas/workflow-run';
import {
  preparedWorkflowLaunchSchema,
  type ResourceStartIntent,
  type ResourceStartDisposition,
} from '../schemas/resource-start';
import {
  DIRECT_START_HOST_ID,
  capacityWaiters,
  admissionCapacity,
  recordedResourceCapacity,
  type CapacityWaiter,
  type ResourceCapacityOverride,
  checkoutKeys,
  heldCheckouts,
  type ReusableCheckout,
  type QueuedStart,
  type StartBlocker,
  type ResourceSlotOccupancy,
  compareCodeUnits,
} from '../resource-start-store';
import type { ResourceCapacitySource } from '../schemas/resource-slot';
import { decideStart, heldRequestStatus, storedBlocker } from '../start-admission';
import { queueRankNumber } from '../schemas/resource-slot';
import { liveUsageLimits, NO_STORED_CREDENTIALS } from '../provider-usage-limits';
import { WorkflowNotResumableError } from '../store';
import { isRunArchived, listRunSnapshots, readJson, readSnapshot, readRunState } from './commit';
import { createTransactionView } from './transaction-view';
import { RUN_HOLDS_KIND, readRunHolds } from './run-holds';

const log = createLogger('file-store.admission');

/**
 * What every start here is: on no item, since the file store carries none
 * (`FileStoreUnsupportedError('items')`), and so new in the queue.
 */
const NO_ITEM = { itemId: null, rank: queueRankNumber('new') };

export async function documentPaths(root: string, kind: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(join(root, 'resource', kind));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  return names.filter(name => name.endsWith('.json')).map(name => `resource/${kind}/${name}`);
}

/** The runs a run hold names (`setRunHold`). */
export async function readHeldRuns(root: string): Promise<ReadonlySet<string>> {
  const rows = await readRunHolds(root, await documentPaths(root, RUN_HOLDS_KIND));
  return new Set(rows.map(row => row.runId));
}

export function disposition(row: Request): ResourceStartDisposition {
  if (row.status === 'admitted') return { status: 'admitted', requestId: row.id, runId: row.id };
  if ((row.status === 'queued' || row.status === 'skipped') && row.blocker)
    return { status: row.status, requestId: row.id, blocker: row.blocker };
  throw new Error(`Resource start request '${row.id}' has no executable disposition`);
}

interface BindingIdentity {
  receiptId: string;
  bindingId: string;
}
type PreparationOwner = BindingIdentity & { ownerId: string };
export interface AdmissionTransaction {
  events: WorkflowEventRow[];
  documents: Record<string, unknown>;
  changedDocuments(): Promise<Record<string, unknown>>;
  read<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S> | null>;
  request(id: string): Promise<Request | null>;
  receipt(id: string): Promise<Receipt | null>;
  /** The receipt with the bindings of its document that do not read (`readReceiptDocument`). */
  receiptDocument(id: string): Promise<ReceiptDocument | null>;
  /** The slot document; a `declaredCapacity` replaces its recorded capacity. */
  slot(resource: string, declaredCapacity?: number): Promise<Slot>;
  /** The slot document with only its live holders, as occupancy counts them. */
  live(resource: string): Promise<Slot>;
  /** The runs a run hold keeps (`setRunHold`): they occupy as live runs do after they ended. */
  heldRuns(): Promise<ReadonlySet<string>>;
  /** What decides who may take a slot of `resource`; `runs` is every run. */
  slotRoom(resource: string, runs: readonly WorkflowRun[]): Promise<SlotRoom>;
  occupancy(resource: string, launch?: Request['launch']): Promise<ResourceSlotOccupancy>;
  admit(
    intent: ResourceStartIntent,
    runs: Map<string, WorkflowRun>
  ): Promise<ResourceStartDisposition>;
  admitExisting(row: Request, runs: Map<string, WorkflowRun>): Promise<ResourceStartDisposition>;
  admitPending(
    resource: string,
    declaredCapacity: number | undefined,
    launch: Request['launch']
  ): Promise<StartBlocker | null>;
  binding(input: BindingIdentity): Promise<Binding | undefined>;
  /** `binding` as stored, whether or not it reads; a change through it is written. */
  storedBinding(input: BindingIdentity): Promise<StoredReceipt['bindings'][number] | undefined>;
  owned(input: PreparationOwner): Promise<Binding | undefined>;
  canClaim(id: string): Promise<boolean>;
  /**
   * Decide a resume (`decideStart`) on its checkout's holder, if any, and an admitted failed or
   * paused run's slot, taking the slot when nothing holds it. A running run keeps its own.
   */
  resume(run: WorkflowRun, checkoutHolder: string | undefined): Promise<StartBlocker | null>;
  /** Remove the run holder of an admitted run; whether one was removed. */
  release(id: string): Promise<boolean>;
}

/** A slot's capacity now and where it comes from, its live holders and the runs waiting for it. */
type SlotRoom = Pick<ResourceSlotOccupancy, 'capacity' | 'waiters'> & {
  source: ResourceCapacitySource;
  holders: Slot['holders'];
};

/** A live or held run as `occupancy` reads it: whether a run hold keeps it, and whether it waits. */
type OccupyingRun = WorkflowRun & { held: boolean; waiting: boolean };

export function createAdmissionTransaction(
  root: string,
  listReusableCheckouts: () => Promise<readonly ReusableCheckout[]> = async () => [],
  resourceCapacity: ResourceCapacityOverride = async () => undefined
): AdmissionTransaction {
  const documents: Record<string, unknown> = {};
  const events: WorkflowEventRow[] = [];
  const slots = new Map<string, Slot>();
  const receipts = new Map<string, ReceiptDocument>();
  async function read<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S> | null> {
    const raw = path in documents ? documents[path] : await readJson(join(root, path));
    return raw === undefined ? null : schema.parse(raw);
  }
  const request = (id: string): Promise<Request | null> =>
    read(pathFor('requests', id), requestSchema);
  async function receiptDocument(id: string): Promise<ReceiptDocument | null> {
    const path = pathFor('receipts', id);
    const row =
      receipts.get(id) ??
      (await read(
        path,
        z.unknown().transform(raw => readReceiptDocument(raw, path))
      ));
    if (row) receipts.set(id, row);
    return row;
  }
  const receipt = async (id: string): Promise<Receipt | null> =>
    (await receiptDocument(id))?.receipt ?? null;
  async function slot(resource: string, declaredCapacity?: number): Promise<Slot> {
    const path = pathFor('slots', resource);
    const schema = slotSchema(join(root, path));
    const row =
      slots.get(resource) ??
      (await read(path, schema)) ??
      schema.parse({
        capacity: recordedResourceCapacity(undefined, declaredCapacity),
        holders: [],
        queue: [],
      });
    row.capacity = recordedResourceCapacity(row.capacity, declaredCapacity);
    documents[path] = row;
    slots.set(resource, row);
    return row;
  }
  let held: Promise<ReadonlySet<string>> | undefined;
  /** Read once per transaction; only the engine writes run holds, never inside admission. */
  function heldRuns(): Promise<ReadonlySet<string>> {
    held ??= readHeldRuns(root);
    return held;
  }
  async function live(resource: string): Promise<Slot> {
    const row = await slot(resource);
    const holders: typeof row.holders = [];
    const kept = await heldRuns();
    for (const holder of row.holders) {
      if (holder.kind === 'attempt') {
        if (!isOwnerProvablyGone(holder.owner)) holders.push(holder);
      } else {
        const run = await readSnapshot(root, holder.id);
        if (run && (!isTerminalRunStatus(run.status) || kept.has(run.id))) holders.push(holder);
      }
    }
    row.holders = holders;
    return row;
  }
  async function hasSlotMembership(
    id: string,
    resource?: string,
    associationKnown = false
  ): Promise<boolean> {
    for (const path of await documentPaths(root, 'slots')) {
      if (resource !== undefined && path === pathFor('slots', resource)) continue;
      let raw: unknown;
      try {
        raw = path in documents ? documents[path] : await readJson(join(root, path));
        const row = slotMembershipSchema.optional().parse(raw);
        if (hasReadableSlotMembership(row, id)) return true;
      } catch (error) {
        const damagedDocument = error instanceof SyntaxError || error instanceof z.ZodError;
        // A damaged component cannot erase contradictory membership in the other component.
        if (associationKnown && damagedDocument && !hasReadableSlotMembership(raw, id)) continue;
        throw new Error(`Invalid resource slot membership '${path}'`, { cause: error });
      }
    }
    return false;
  }
  /** The stored start request of run `id`, unparsed. */
  async function rawRequest(id: string): Promise<unknown> {
    const path = pathFor('requests', id);
    return path in documents ? documents[path] : await readJson(join(root, path));
  }
  /**
   * Whether a run the slot does not list as admitted was admitted there: a slot written before
   * it kept that list. Its request names the resource, and no other slot lists the run. A
   * damaged request proves nothing; `occupancy` reports it.
   */
  async function admittedBeforeList(id: string, resource: string): Promise<boolean> {
    let raw: unknown;
    try {
      raw = await rawRequest(id);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return false;
    }
    const envelope = requestEnvelopeSchema.safeParse(raw);
    return (
      envelope.success &&
      envelope.data.resource === resource &&
      !(await hasSlotMembership(id, resource))
    );
  }
  async function slotRoom(resource: string, runs: readonly WorkflowRun[]): Promise<SlotRoom> {
    const row = await live(resource);
    const { limit, source } = admissionCapacity(await resourceCapacity(resource), row.capacity);
    return {
      capacity: limit,
      source,
      holders: row.holders,
      waiters: await waiters(resource, runs),
    };
  }
  /** The runs among `runs` that wait for a slot of `resource` (`capacityWaiters`), in order. */
  async function waiters(
    resource: string,
    runs: readonly WorkflowRun[]
  ): Promise<CapacityWaiter[]> {
    const row = await live(resource);
    const candidates: WorkflowRun[] = [];
    for (const run of runs) {
      if (capacityWaiters([run]).length === 0) continue;
      if (row.holders.some(holder => holder.kind === 'run' && holder.id === run.id)) continue;
      if (row.admitted.includes(run.id) || (await admittedBeforeList(run.id, resource)))
        candidates.push(run);
    }
    return capacityWaiters(candidates);
  }
  async function occupancyRun(
    run: OccupyingRun,
    resource: string,
    local: boolean,
    checkouts: ReadonlySet<string>,
    reusable: readonly ReusableCheckout[]
  ) {
    try {
      const raw = await rawRequest(run.id);
      if (local)
        return {
          kind: 'local' as const,
          run: {
            ...run,
            launch: requestSchema
              .extend({ resource: z.literal(resource), status: z.literal('admitted') })
              .parse(raw).launch,
          },
        };
      return await nonlocalOccupancyRun(run, resource, raw, checkouts, reusable);
    } catch (error) {
      if (local || !(error instanceof z.ZodError || error instanceof SyntaxError)) throw error;
      return corruptForeignOccupancy(run, await hasSlotMembership(run.id, resource), error);
    }
  }
  function independentCheckout(
    run: WorkflowRun,
    resource: string,
    raw: unknown,
    envelope: z.infer<typeof requestEnvelopeSchema> | null,
    checkouts: ReadonlySet<string>,
    reusable: readonly ReusableCheckout[]
  ): boolean {
    if (!envelope && run.working_path) {
      const held = checkoutKeys(undefined, run.working_path, reusable);
      if (![...held].some(key => checkouts.has(key))) return true;
    }
    if (envelope && (envelope.resource !== resource || capacityWaiters([run]).length === 0)) {
      const row = requestSchema.safeParse(raw);
      if (row.success && row.data.id === run.id && row.data.launch.run.id === run.id) {
        const held = checkoutKeys(row.data.launch, run.working_path, reusable);
        if (held.size > 0 && ![...held].some(key => checkouts.has(key))) return true;
      }
    }
    return false;
  }
  async function nonlocalOccupancyRun(
    run: OccupyingRun,
    resource: string,
    raw: unknown,
    checkouts: ReadonlySet<string>,
    reusable: readonly ReusableCheckout[]
  ) {
    const envelope = raw === undefined ? null : requestEnvelopeSchema.parse(raw);
    if (independentCheckout(run, resource, raw, envelope, checkouts, reusable)) return null;
    if (run.waiting) {
      const row = requestSchema
        .refine(row => row.id === run.id && row.launch.run.id === run.id, {
          message: `Admitted resource request '${run.id}' does not identify the waiting run`,
        })
        .parse(raw);
      return { kind: 'local' as const, run: { ...run, launch: row.launch } };
    }
    const knownForeign = await hasSlotMembership(run.id, resource);
    // Without a capacity refusal, old released slots have no independent membership.
    // A readable envelope alone cannot establish capacity membership.
    if (!knownForeign && envelope)
      return {
        kind: 'unknown' as const,
        run: { ...run, launch: preparedWorkflowLaunchSchema.parse(envelope.launch) },
      };
    if (
      !holdsCheckout({
        status: run.status,
        admitted: knownForeign || envelope !== null,
        held: run.held,
      })
    )
      return null;
    const launch = envelope ? preparedWorkflowLaunchSchema.parse(envelope.launch) : undefined;
    return {
      kind: 'foreign' as const,
      run: { ...run, launch },
      unknown: knownForeign && !launch && !run.working_path,
    };
  }
  function corruptForeignOccupancy(
    run: WorkflowRun & { held: boolean },
    knownForeign: boolean,
    error: z.ZodError | SyntaxError
  ) {
    if (!holdsCheckout({ status: run.status, admitted: knownForeign, held: run.held })) return null;
    // A released paused run may still be local. Only proven foreign membership
    // permits the corruption fallback, which allows read-only concurrency.
    if (!knownForeign) throw error;
    // Corrupt foreign requests still hold their recorded path and registered aliases.
    // Without a path, guarded starts must wait for the holder to end.
    log.error(
      { runId: run.id },
      run.working_path
        ? 'foreign_request_invalid_using_working_path'
        : 'foreign_request_invalid_checkout_unknown'
    );
    tellOperator(
      `The start request of run ${run.id} cannot be read, so new starts may wait for it to end.`
    );
    return { kind: 'foreign' as const, run, unknown: !run.working_path };
  }

  async function queuedStarts(resource: string, ids: string[]) {
    const queue: QueuedStart[] = [];
    for (const id of ids) {
      try {
        const start = queuedRequestSchema(id, pathFor('slots', resource)).parse(await request(id));
        queue.push({ ...start, ...NO_ITEM });
      } catch (error) {
        if (!(error instanceof z.ZodError || error instanceof SyntaxError)) throw error;
        const queueError = new Error(`Queued resource request '${id}' is invalid`, {
          cause: error,
        });
        log.error({ requestId: id, err: queueError }, 'queued_request_invalid_drain_prefix_only');
        tellOperator(
          `${queueError.message}; the starts queued after it wait until it is withdrawn.`
        );
        return { queue, queueError };
      }
    }
    return { queue };
  }
  // Paused runs, and so waiters, live only on run rows: finding them scans every run, as
  // the due scan does.
  // With `besideSharers` the checkouts of the runs `launch` works beside are left out.
  async function occupancy(
    resource: string,
    launch?: Request['launch'],
    besideSharers = false
  ): Promise<ResourceSlotOccupancy> {
    const row = await live(resource);
    const queued = await queuedStarts(resource, row.queue);
    const { queue } = queued;
    const reusable = await listReusableCheckouts();
    // Only the keys: which runs could overlap the queue or the incoming launch. Whether a
    // queued declaration reads is `validQueuedStarts`' to report, not this probe's.
    const checkouts = new Set(
      (launch ? [...queue, { launch }] : queue).flatMap(start => [
        ...checkoutKeys(start.launch, undefined, reusable),
      ])
    );
    const foreign: (WorkflowRun & { launch?: Request['launch'] })[] = [];
    const possiblyLocal: (WorkflowRun & { launch: Request['launch'] })[] = [];
    const runs = (await listRunSnapshots(root)).sort(
      (a, b) => a.started_at.getTime() - b.started_at.getTime() || compareCodeUnits(a.id, b.id)
    );
    let unknownForeignCheckoutHolder: string | undefined;
    const kept = await heldRuns();
    const { capacity, holders, waiters: waiting } = await slotRoom(resource, runs);
    for (const run of runs) {
      // An ended run occupies while a run hold keeps it, as a live one does.
      if (isTerminalRunStatus(run.status) && !kept.has(run.id)) continue;
      const holder = await occupancyRun(
        {
          ...run,
          held: kept.has(run.id),
          waiting: waiting.some(waiter => waiter.id === run.id),
        },
        resource,
        row.admitted.includes(run.id) ||
          row.holders.some(holder => holder.kind === 'run' && holder.id === run.id),
        checkouts,
        reusable
      );
      if (holder?.kind === 'local' || holder?.kind === 'unknown') possiblyLocal.push(holder.run);
      else if (holder) {
        foreign.push(holder.run);
        if (holder.unknown) unknownForeignCheckoutHolder ??= run.id;
      }
    }
    const byId = new Map(runs.map(run => [run.id, run]));
    const keepsOut = (run: WorkflowRun): boolean =>
      !(besideSharers && launch) ||
      !sharesCheckout(launch.run.id, run.id, onePath(launch.execution.cwd), byId);
    return {
      capacity,
      reusableCheckouts: reusable,
      holders,
      waiters: waiting,
      ...queued,
      heldCheckouts: heldCheckouts(possiblyLocal.filter(keepsOut), reusable),
      foreignHeldCheckouts: heldCheckouts(foreign.filter(keepsOut), reusable),
      unknownForeignCheckoutHolder,
      heldItems: new Map(),
      usageLimits: await liveUsageLimits(
        runs,
        Date.now(),
        async ids => {
          const failures = new Map<string, WorkflowEventRow[]>();
          for (const id of ids)
            failures.set(
              id,
              ((await readRunState(root, id))?.events ?? []).filter(
                event => event.event_type === 'node_failed'
              )
            );
          return failures;
          // This store holds no stored credentials, so no switch releases a limit.
        },
        NO_STORED_CREDENTIALS
      ),
    };
  }
  async function admitExisting(
    row: Request,
    runs: Map<string, WorkflowRun>
  ): Promise<ResourceStartDisposition> {
    // A deleted run's ID stays reserved, as in createWorkflowRun.
    if (
      runs.has(row.id) ||
      (await readSnapshot(root, row.id)) ||
      (await isRunArchived(root, row.id))
    )
      throw new Error(`Run already exists: ${row.id}`);
    await createTransactionView(runs, [], async () => null, new Map(), heldRuns).createWorkflowRun(
      row.launch.run
    );
    row.status = 'admitted';
    row.blocker = null;
    const resource = await slot(row.resource);
    resource.queue = resource.queue.filter(id => id !== row.id);
    resource.holders.push({ kind: 'run', id: row.id });
    if (!resource.admitted.includes(row.id)) resource.admitted.push(row.id);
    documents[pathFor('requests', row.id)] = row;
    return disposition(row);
  }
  async function admit(
    intent: ResourceStartIntent,
    runs: Map<string, WorkflowRun>
  ): Promise<ResourceStartDisposition> {
    const resource = await slot(intent.resource, intent.capacity);
    const previous = await request(intent.launch.run.id);
    // A start prepared again after a drain sent it back: its earlier request, withdrawn and no
    // longer its binding's, has the start's id too and is replaced.
    if (previous && !(intent.receipt && previous.status === 'withdrawn'))
      return disposition(previous);
    const launch = preparedWorkflowLaunchSchema.parse(intent.launch);
    const held = decideStart({
      resource: {
        slot: await occupancy(intent.resource, launch),
        launch,
        hostId: intent.hostId,
        ...NO_ITEM,
      },
    });
    const blocker = storedBlocker(held);
    const head = z.object({ seq: z.number() }).parse(await readJson(join(root, 'head.json')));
    const row: Request = {
      id: intent.launch.run.id,
      resource: intent.resource,
      hostId: intent.hostId,
      overlap: intent.overlap,
      status: held && blocker ? heldRequestStatus(held, intent.overlap) : 'queued',
      blocker,
      launch,
      position: head.seq + 1,
    };
    documents[pathFor('requests', row.id)] = row;
    if (intent.receipt) {
      const item = await binding(intent.receipt);
      if (!item) throw new Error('Resource start receipt binding missing');
      item.requestIds.push(row.id);
    }
    if (!blocker) return admitExisting(row, runs);
    if (row.status === 'queued') resource.queue.push(row.id);
    await recordSkippedFireNotice(intent, row, runs);
    return disposition(row);
  }
  async function admitPending(
    resourceName: string,
    declaredCapacity: number | undefined,
    launch: Request['launch']
  ): Promise<StartBlocker | null> {
    const id = launch.run.id;
    const resource = await slot(resourceName);
    const previous = await request(id);
    if (previous?.status === 'admitted') return null;
    if (previous) throw new Error(`Run '${id}' already has a ${previous.status} resource request`);
    const run = await readSnapshot(root, id);
    if (run?.status !== 'pending')
      throw new Error(`Run '${id}' is ${run?.status ?? 'missing'}, not pending`);
    // This store has no install hold, items or run limit: only the resource decides.
    const blocker = decideStart({
      resource: {
        slot: {
          ...(await occupancy(resourceName, launch, true)),
          capacity: admissionCapacity(
            await resourceCapacity(resourceName),
            recordedResourceCapacity(resource.capacity, declaredCapacity)
          ).limit,
        },
        launch,
        hostId: DIRECT_START_HOST_ID,
        ...NO_ITEM,
      },
    });
    // Only preparation records a start's providers, so a hand start is never held for one.
    if (blocker?.holds === 'usage-limit')
      throw new Error(`Hand start '${id}' records providers, which only a binding start does`);
    if (blocker?.holds === 'items-limit')
      throw new Error(`Hand start '${id}' met an items limit, which this store never reads`);
    if (blocker) return blocker;
    const head = z.object({ seq: z.number() }).parse(await readJson(join(root, 'head.json')));
    documents[pathFor('requests', id)] = {
      id,
      resource: resourceName,
      hostId: DIRECT_START_HOST_ID,
      overlap: 'queue',
      status: 'admitted',
      blocker: null,
      launch,
      position: head.seq + 1,
    } satisfies Request;
    resource.holders.push({ kind: 'run', id });
    resource.admitted.push(id);
    return null;
  }
  async function recordSkippedFireNotice(
    intent: ResourceStartIntent,
    row: Request,
    runs: Map<string, WorkflowRun>
  ): Promise<void> {
    if (row.status !== 'skipped' || !intent.receipt) return;
    const owner = await receipt(intent.receipt.receiptId);
    if (!owner) throw new Error('Resource start receipt missing');
    const notice = skippedFireNotice(
      owner,
      { ...intent, bindingId: intent.receipt.bindingId },
      disposition(row)
    );
    if (notice) {
      const state = await readRunState(root, notice.runId);
      if (!state) throw new Error(`Run missing: ${notice.runId}`);
      const history = [
        ...state.events,
        ...events.filter(event => event.workflow_run_id === notice.runId),
      ];
      if (
        history.filter(event => event.event_type === 'workflow_notice').length >=
        WORKFLOW_NOTICE_LIMITS.perRun
      )
        return;
      runs.set(notice.runId, state.run);
      const view = createTransactionView(runs, history, async () => null, new Map(), heldRuns);
      await view.persistWorkflowEvent({
        workflow_run_id: notice.runId,
        event_type: 'workflow_notice',
        data: notice.data,
      });
      events.push(...history.slice(-1));
    }
  }
  async function storedBinding(
    input: BindingIdentity
  ): Promise<StoredReceipt['bindings'][number] | undefined> {
    const row = await receiptDocument(input.receiptId);
    const item = row?.document.bindings.find(item => item.bindingId === input.bindingId);
    // The document, not the readable view: a write keeps a damaged sibling as stored.
    if (row && item) documents[pathFor('receipts', input.receiptId)] = row.document;
    return item;
  }
  async function binding(input: BindingIdentity): Promise<Binding | undefined> {
    const stored = await storedBinding(input);
    // A readable binding is the same object in the document and in the view.
    return (await receipt(input.receiptId))?.bindings.find(item => item === stored);
  }
  async function owned(input: PreparationOwner): Promise<Binding | undefined> {
    const item = await binding(input);
    return item?.status === 'preparing' && item.ownerId === input.ownerId ? item : undefined;
  }
  async function canClaim(id: string): Promise<boolean> {
    const row = await request(id);
    if (!row) return true;
    return (
      row.status === 'admitted' &&
      (await slot(row.resource)).holders.some(h => h.kind === 'run' && h.id === id)
    );
  }
  async function resume(
    run: WorkflowRun,
    checkoutHolder: string | undefined
  ): Promise<StartBlocker | null> {
    const row = await request(run.id);
    if (row?.status !== 'admitted') {
      if (await hasSlotMembership(run.id))
        throw new Error(`Run '${run.id}' has slot membership but no matching admitted request`);
      return decideStart({ checkoutHolder });
    }
    if (row.id !== run.id || row.launch.run.id !== run.id)
      throw new Error(`Admitted resource request '${run.id}' does not identify the resumed run`);
    const resource = await slot(row.resource);
    if (await hasSlotMembership(run.id, row.resource, true))
      throw new Error(`Admitted resource request '${run.id}' disagrees with its slot membership`);
    // A `running` run resumed with an `ownerless` cursor still holds the slot it was
    // admitted to; it keeps that slot and takes no other. Without it, the run is refused.
    if (run.status === 'running') {
      if (resource.holders.some(h => h.kind === 'run' && h.id === run.id))
        return decideStart({ checkoutHolder });
      throw new WorkflowNotResumableError(run.id, run.status);
    }
    if (!isResumableRunStatus(run.status)) throw new WorkflowNotResumableError(run.id, run.status);
    if (!resource.admitted.includes(run.id)) resource.admitted.push(run.id);
    const held = decideStart({
      checkoutHolder,
      resume: {
        slot: await occupancy(row.resource, row.launch),
        run: { ...run, status: run.status },
      },
    });
    if (held) return held;
    if (!resource.holders.some(h => h.kind === 'run' && h.id === run.id))
      resource.holders.push({ kind: 'run', id: run.id });
    return null;
  }
  async function release(id: string): Promise<boolean> {
    const row = await request(id);
    if (row?.status !== 'admitted') return false;
    const resource = await slot(row.resource);
    const holders = resource.holders.filter(h => h.kind !== 'run' || h.id !== id);
    if (holders.length === resource.holders.length) return false;
    if (!resource.admitted.includes(id)) resource.admitted.push(id);
    resource.holders = holders;
    return true;
  }
  async function changedDocuments(): Promise<Record<string, unknown>> {
    const changed: Record<string, unknown> = {};
    for (const [path, value] of Object.entries(documents)) {
      if (!isDeepStrictEqual(await readJson(join(root, path)), JSON.parse(JSON.stringify(value))))
        changed[path] = value;
    }
    return changed;
  }
  return {
    events,
    documents,
    changedDocuments,
    read,
    heldRuns,
    request,
    receipt,
    receiptDocument,
    slot,
    live,
    slotRoom,
    occupancy,
    admit,
    admitExisting,
    admitPending,
    binding,
    storedBinding,
    owned,
    canClaim,
    resume,
    release,
  };
}
