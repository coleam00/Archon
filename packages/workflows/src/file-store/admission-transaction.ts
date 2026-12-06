import { WORKFLOW_NOTICE_LIMITS } from '../workflow-notice';
import type { WorkflowEventRow } from '../schemas/workflow-event';
import {
  slotMembershipSchema,
  hasReadableSlotMembership,
  slotSchema,
  requestSchema,
  queuedRequestSchema,
  requestEnvelopeSchema,
  receiptSchema,
  pathFor,
  type Request,
  type Slot,
  type Receipt,
  type Binding,
} from './admission-documents';
import { holdsWorkflowPath } from '../workflow-path-lock';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { createLogger } from '@archon/paths/logger';
import { isOwnerProvablyGone } from '@archon/paths/process-owner';
import { isTerminalRunStatus, type WorkflowRun } from '../schemas/workflow-run';
import {
  preparedWorkflowLaunchSchema,
  type ResourceStartIntent,
  type ResourceStartDisposition,
} from '../schemas/resource-start';
import {
  DIRECT_START_HOST_ID,
  capacityWaiters,
  recordedResourceCapacity,
  type ResourceCapacityOverride,
  skippedFireNotice,
  heldCheckouts,
  type ReusableCheckout,
  resourceResumeBlocker,
  resourceStartBlocker,
  resumeLaunch,
  type QueuedStart,
  type ResourceBlocker,
  type ResourceSlotOccupancy,
  compareCodeUnits,
} from '../resource-start-store';
import { WorkflowNotResumableError } from '../store';
import { drainableStarts } from '../host-start-decision';
import { isQueuedResume } from '../schemas/pause-cause';
import { isRunArchived, listRunSnapshots, readJson, readSnapshot, readRunState } from './commit';
import { createTransactionView } from './transaction-view';

const log = createLogger('file-store.admission');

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
  /** The slot document; a `declaredCapacity` replaces its recorded capacity. */
  slot(resource: string, declaredCapacity?: number): Promise<Slot>;
  occupancy(resource: string, launch?: Request['launch']): Promise<ResourceSlotOccupancy>;
  admit(
    intent: ResourceStartIntent,
    runs: Map<string, WorkflowRun>
  ): Promise<ResourceStartDisposition>;
  admitExisting(row: Request, runs: Map<string, WorkflowRun>): Promise<ResourceStartDisposition>;
  admitPending(
    resource: string,
    capacity: number,
    launch: Request['launch']
  ): Promise<ResourceBlocker | null>;
  binding(input: BindingIdentity): Promise<Binding | undefined>;
  owned(input: PreparationOwner): Promise<Binding | undefined>;
  canClaim(id: string): Promise<boolean>;
  /**
   * Take a slot for a failed or paused run's resume, or say what blocks it. A running run
   * keeps its own. A failed run is decided as a start of its recorded checkout
   * (`resumeLaunch`); a queued resume, as its host's drain would decide its request.
   */
  resume(run: WorkflowRun): Promise<ResourceBlocker | null>;
  /** Queue a refused failed run's own request again, at its first place in its host's queue. */
  queueResume(run: WorkflowRun, blocker: ResourceBlocker): Promise<void>;
  /** Admit a queued resume's request a drain reached; false when `row` starts no existing run. */
  admitQueuedResume(row: Request): Promise<boolean>;
  /** Withdraw the queued request of a run that ended while it waited as a queued resume. */
  withdrawQueuedRunRequest(id: string): Promise<void>;
  /** Remove the run holder of an admitted run; whether one was removed. */
  release(id: string): Promise<boolean>;
}

export function createAdmissionTransaction(
  root: string,
  listReusableCheckouts: () => Promise<readonly ReusableCheckout[]> = async () => [],
  resourceCapacity: ResourceCapacityOverride = async () => undefined
): AdmissionTransaction {
  const documents: Record<string, unknown> = {};
  const events: WorkflowEventRow[] = [];
  const slots = new Map<string, Slot>();
  const receipts = new Map<string, z.infer<typeof receiptSchema>>();
  async function read<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S> | null> {
    const raw = path in documents ? documents[path] : await readJson(join(root, path));
    return raw === undefined ? null : schema.parse(raw);
  }
  const request = (id: string): Promise<Request | null> =>
    read(pathFor('requests', id), requestSchema);
  async function receipt(id: string): Promise<Receipt | null> {
    const row = receipts.get(id) ?? (await read(pathFor('receipts', id), receiptSchema));
    if (row) receipts.set(id, row);
    return row;
  }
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
  async function live(resource: string): Promise<Slot> {
    const row = await slot(resource);
    const holders: typeof row.holders = [];
    for (const holder of row.holders) {
      if (holder.kind === 'attempt') {
        if (!isOwnerProvablyGone(holder.owner)) holders.push(holder);
      } else {
        const run = await readSnapshot(root, holder.id);
        if (run && !isTerminalRunStatus(run.status)) holders.push(holder);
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
  async function occupancyRun(
    run: WorkflowRun,
    resource: string,
    local: boolean,
    checkouts: ReadonlyMap<string, string>,
    reusable: readonly ReusableCheckout[]
  ) {
    try {
      const path = pathFor('requests', run.id);
      const raw = path in documents ? documents[path] : await readJson(join(root, path));
      // A queued resume holds its checkout as a live run, like any run before its admission.
      const waiting = isQueuedResume(run) ? requestSchema.safeParse(raw) : undefined;
      if (
        !local &&
        waiting?.success === true &&
        waiting.data.status === 'queued' &&
        waiting.data.id === run.id
      )
        return holdsWorkflowPath(run)
          ? {
              kind: 'foreign' as const,
              run: { ...run, launch: waiting.data.launch, requestQueued: true },
              unknown: false,
            }
          : null;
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
    checkouts: ReadonlyMap<string, string>,
    reusable: readonly ReusableCheckout[]
  ): boolean {
    if (!envelope && run.working_path) {
      const held = heldCheckouts([run], reusable);
      if (![...held.keys()].some(key => checkouts.has(key))) return true;
    }
    if (envelope && (envelope.resource !== resource || capacityWaiters([run]).length === 0)) {
      const row = requestSchema.safeParse(raw);
      if (row.success && row.data.id === run.id && row.data.launch.run.id === run.id) {
        const held = heldCheckouts([{ ...run, launch: row.data.launch }], reusable);
        if (held.size > 0 && ![...held.keys()].some(key => checkouts.has(key))) return true;
      }
    }
    return false;
  }
  async function nonlocalOccupancyRun(
    run: WorkflowRun,
    resource: string,
    raw: unknown,
    checkouts: ReadonlyMap<string, string>,
    reusable: readonly ReusableCheckout[]
  ) {
    const envelope = raw === undefined ? null : requestEnvelopeSchema.parse(raw);
    if (independentCheckout(run, resource, raw, envelope, checkouts, reusable)) return null;
    const knownForeign = await hasSlotMembership(run.id, resource);
    if (!knownForeign && envelope?.resource === resource && capacityWaiters([run]).length > 0) {
      const row = requestSchema
        .refine(row => row.id === run.id && row.launch.run.id === run.id, {
          message: `Admitted resource request '${run.id}' does not identify the waiting run`,
        })
        .parse(raw);
      return { kind: 'local' as const, run: { ...run, launch: row.launch } };
    }
    // Without a capacity refusal, old released slots have no independent membership.
    // A readable envelope alone cannot establish capacity membership.
    if (!knownForeign && envelope)
      return {
        kind: 'unknown' as const,
        run: { ...run, launch: preparedWorkflowLaunchSchema.parse(envelope.launch) },
      };
    if (!holdsWorkflowPath(run)) return null;
    const launch = envelope ? preparedWorkflowLaunchSchema.parse(envelope.launch) : undefined;
    return {
      kind: 'foreign' as const,
      run: { ...run, launch },
      unknown: knownForeign && !launch && !run.working_path,
    };
  }
  function corruptForeignOccupancy(
    run: WorkflowRun,
    knownForeign: boolean,
    error: z.ZodError | SyntaxError
  ) {
    if (!holdsWorkflowPath(run)) return null;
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
    return { kind: 'foreign' as const, run, unknown: !run.working_path };
  }

  async function queuedStarts(resource: string, ids: string[]) {
    const queue: QueuedStart[] = [];
    for (const id of ids) {
      try {
        const start = queuedRequestSchema(id, pathFor('slots', resource)).parse(await request(id));
        // The file store carries no items (`FileStoreUnsupportedError('items')`).
        queue.push({ ...start, itemId: null });
      } catch (error) {
        if (!(error instanceof z.ZodError || error instanceof SyntaxError)) throw error;
        const queueError = new Error(`Queued resource request '${id}' is invalid`, {
          cause: error,
        });
        log.error({ requestId: id, err: queueError }, 'queued_request_invalid_drain_prefix_only');
        return { queue, queueError };
      }
    }
    return { queue };
  }
  // Paused runs, and so waiters, live only on run rows: finding them scans every run, as
  // the due scan does.
  async function occupancy(
    resource: string,
    launch?: Request['launch']
  ): Promise<ResourceSlotOccupancy> {
    const row = await live(resource);
    const queued = await queuedStarts(resource, row.queue);
    const { queue } = queued;
    const reusable = await listReusableCheckouts();
    const checkouts = heldCheckouts(
      launch ? [...queue, { id: launch.run.id, launch }] : queue,
      reusable
    );
    const admittedRuns: (WorkflowRun & { launch: Request['launch'] })[] = [];
    const foreign: (WorkflowRun & { launch?: Request['launch'] })[] = [];
    const possiblyLocal: (WorkflowRun & { launch: Request['launch'] })[] = [];
    const runs = (await listRunSnapshots(root)).sort(
      (a, b) => a.started_at.getTime() - b.started_at.getTime() || compareCodeUnits(a.id, b.id)
    );
    let unknownForeignCheckoutHolder: string | undefined;
    for (const run of runs) {
      if (isTerminalRunStatus(run.status)) continue;
      const holder = await occupancyRun(
        run,
        resource,
        row.admitted.includes(run.id) ||
          row.holders.some(holder => holder.kind === 'run' && holder.id === run.id),
        checkouts,
        reusable
      );
      if (holder?.kind === 'local') {
        admittedRuns.push(holder.run);
        possiblyLocal.push(holder.run);
      } else if (holder?.kind === 'unknown') possiblyLocal.push(holder.run);
      else if (holder) {
        foreign.push(holder.run);
        if (holder.unknown) unknownForeignCheckoutHolder ??= run.id;
      }
    }
    return {
      capacity: (await resourceCapacity(resource)) ?? row.capacity,
      reusableCheckouts: reusable,
      holders: row.holders,
      waiters: capacityWaiters(
        admittedRuns.filter(run => !row.holders.some(h => h.kind === 'run' && h.id === run.id))
      ),
      ...queued,
      heldCheckouts: heldCheckouts(possiblyLocal, reusable),
      foreignHeldCheckouts: heldCheckouts(foreign, reusable),
      unknownForeignCheckoutHolder,
      heldItems: new Map(),
      // This store holds no items, so no start has priority.
      priorityItems: new Set(),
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
    await createTransactionView(runs, [], async () => null, new Map()).createWorkflowRun(
      row.launch.run
    );
    await admitQueued(row);
    return disposition(row);
  }
  /** A queued request becomes admitted and its run takes a slot. */
  async function admitQueued(row: Request): Promise<void> {
    row.status = 'admitted';
    row.blocker = null;
    const resource = await slot(row.resource);
    resource.queue = resource.queue.filter(id => id !== row.id);
    resource.holders.push({ kind: 'run', id: row.id });
    if (!resource.admitted.includes(row.id)) resource.admitted.push(row.id);
    documents[pathFor('requests', row.id)] = row;
  }
  async function admitQueuedResume(row: Request): Promise<boolean> {
    const run = await readSnapshot(root, row.id);
    if (!run) return false;
    if (!isQueuedResume(run))
      throw new Error(`Queued resource request '${row.id}' already has a ${run.status} run`);
    await admitQueued(row);
    return true;
  }
  async function queueResume(run: WorkflowRun, blocker: ResourceBlocker): Promise<void> {
    const row = await request(run.id);
    if (row?.status !== 'admitted' || !run.working_path)
      throw new Error(`Run '${run.id}' has no admitted request to queue again`);
    row.status = 'queued';
    row.blocker = blocker;
    row.launch = resumeLaunch(row.launch, run.working_path);
    documents[pathFor('requests', row.id)] = row;
    const resource = await slot(row.resource);
    resource.admitted = resource.admitted.filter(id => id !== row.id);
    resource.holders = resource.holders.filter(h => h.kind !== 'run' || h.id !== row.id);
    // Its first place: ahead of every request queued after it was first requested.
    let at = resource.queue.length;
    for (const [index, id] of resource.queue.entries()) {
      const other = await request(id);
      if (other && other.position > row.position) {
        at = index;
        break;
      }
    }
    resource.queue.splice(at, 0, row.id);
  }
  async function withdrawQueuedRunRequest(id: string): Promise<void> {
    const row = await request(id);
    if (row?.status !== 'queued') return;
    row.status = 'withdrawn';
    documents[pathFor('requests', id)] = row;
    const resource = await slot(row.resource);
    resource.queue = resource.queue.filter(key => key !== id);
  }
  async function admit(
    intent: ResourceStartIntent,
    runs: Map<string, WorkflowRun>
  ): Promise<ResourceStartDisposition> {
    const resource = await slot(intent.resource, intent.capacity);
    const previous = await request(intent.launch.run.id);
    if (previous) return disposition(previous);
    const launch = preparedWorkflowLaunchSchema.parse(intent.launch);
    const blocker = resourceStartBlocker(
      await occupancy(intent.resource, launch),
      launch,
      intent.hostId,
      null
    );
    const head = z.object({ seq: z.number() }).parse(await readJson(join(root, 'head.json')));
    const row: Request = {
      id: intent.launch.run.id,
      resource: intent.resource,
      hostId: intent.hostId,
      overlap: intent.overlap,
      status: blocker && intent.overlap === 'skip' ? 'skipped' : 'queued',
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
    declaredCapacity: number,
    launch: Request['launch']
  ): Promise<ResourceBlocker | null> {
    const id = launch.run.id;
    const resource = await slot(resourceName);
    const previous = await request(id);
    if (previous?.status === 'admitted') return null;
    if (previous) throw new Error(`Run '${id}' already has a ${previous.status} resource request`);
    const run = await readSnapshot(root, id);
    if (run?.status !== 'pending')
      throw new Error(`Run '${id}' is ${run?.status ?? 'missing'}, not pending`);
    const blocker = resourceStartBlocker(
      {
        ...(await occupancy(resourceName, launch)),
        capacity: (await resourceCapacity(resourceName)) ?? declaredCapacity,
      },
      launch,
      DIRECT_START_HOST_ID,
      null
    );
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
      const view = createTransactionView(runs, history, async () => null, new Map());
      await view.persistWorkflowEvent({
        workflow_run_id: notice.runId,
        event_type: 'workflow_notice',
        data: notice.data,
      });
      events.push(...history.slice(-1));
    }
  }
  async function binding(input: BindingIdentity): Promise<Binding | undefined> {
    const row = await receipt(input.receiptId);
    const item = row?.bindings.find(item => item.bindingId === input.bindingId);
    if (row && item) documents[pathFor('receipts', row.id)] = row;
    return item;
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
  async function resume(run: WorkflowRun): Promise<ResourceBlocker | null> {
    const row = await request(run.id);
    // Once a drain admitted its request, a queued resume resumes as a paused run holding its slot.
    if (row?.status === 'queued' && isQueuedResume(run)) return claimQueuedResume(row);
    if (row?.status !== 'admitted') {
      if (await hasSlotMembership(run.id))
        throw new Error(`Run '${run.id}' has slot membership but no matching admitted request`);
      return null;
    }
    if (row.id !== run.id || row.launch.run.id !== run.id)
      throw new Error(`Admitted resource request '${run.id}' does not identify the resumed run`);
    const resource = await slot(row.resource);
    if (await hasSlotMembership(run.id, row.resource, true))
      throw new Error(`Admitted resource request '${run.id}' disagrees with its slot membership`);
    // A `running` run resumed with an `ownerless` cursor still holds the slot it was
    // admitted to; it keeps that slot and takes no other. Without it, the run is refused.
    if (run.status === 'running') {
      if (resource.holders.some(h => h.kind === 'run' && h.id === run.id)) return null;
      throw new WorkflowNotResumableError(run.id, run.status);
    }
    if (run.status !== 'failed' && run.status !== 'paused')
      throw new WorkflowNotResumableError(run.id, run.status);
    if (!resource.admitted.includes(run.id)) resource.admitted.push(run.id);
    const blocker = await resumeBlocker(row, { ...run, status: run.status });
    if (blocker) return blocker;
    if (!resource.holders.some(h => h.kind === 'run' && h.id === run.id))
      resource.holders.push({ kind: 'run', id: run.id });
    return null;
  }
  /** A queued resume takes its slot when its host's drain would admit its request now. */
  async function claimQueuedResume(row: Request): Promise<ResourceBlocker | null> {
    // This store keeps no run limit, so the drain decision is the resource's alone.
    const admits = drainableStarts(await occupancy(row.resource), row.hostId);
    if (!admits.some(start => start.id === row.id))
      return row.blocker ?? { kind: 'run', id: row.id };
    await admitQueued(row);
    return null;
  }
  /**
   * What keeps an admitted run's resume from its slot: a paused run's by `resourceResumeBlocker`;
   * a failed run's claim ended, so its resume is a start of the checkout it recorded.
   */
  async function resumeBlocker(
    row: Request,
    run: WorkflowRun & { status: 'failed' | 'paused' }
  ): Promise<ResourceBlocker | null> {
    if (run.status === 'paused')
      return resourceResumeBlocker(await occupancy(row.resource, row.launch), run);
    const launch = run.working_path ? resumeLaunch(row.launch, run.working_path) : row.launch;
    return resourceStartBlocker(await occupancy(row.resource, launch), launch, row.hostId, null);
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
    request,
    receipt,
    slot,
    occupancy,
    admit,
    admitExisting,
    admitPending,
    binding,
    owned,
    canClaim,
    resume,
    queueResume,
    admitQueuedResume,
    withdrawQueuedRunRequest,
    release,
  };
}
