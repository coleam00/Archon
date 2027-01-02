/**
 * Whether a failed run can be resumed from this host: the one decision every attention surface
 * (`failed.resumeRefusal`) and a single run's read (`resume_refusal`) share, made of the checks a resume itself makes, and the limits and
 * cancelled sub-runs it would fail at again. Also the limits its `workflow:` children used up
 * (`failed.childLimits`), which a resume gets past once they are raised.
 */
import { STORED_LOOP_KIND } from '@archon/paths/stored-loop-kind';
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import { capturedWorkflowLoadError } from './captured-workflow-load';
import { failuresNoJoinTook } from './fan-out-failures';
import { readNodeRow } from './node-record-reader';
import { readTerminalRecord } from './run-failure-reason';
import {
  readRunDispatchMetadata,
  readRunStopReason,
  readWorkflowSourceState,
} from './schemas/run-metadata';
import type { WorkflowEventRow } from './schemas/workflow-event';
import type { ChildLimit, FailedResumeRefusal, WorkflowRun } from './schemas/workflow-run';
import { recordedResumeRefusal } from './schemas/workflow-run';
import { isRecoverableFanOutCancel, isResumeCheckoutMissing, type IWorkflowStore } from './store';
import { locateRunSource } from './workflow-source';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  cachedLog ??= createLogger('workflow.attention');
  return cachedLog;
}

/** The store reads the decision needs. */
export type FailedResumeStore = Pick<
  IWorkflowStore,
  'canBeShared' | 'readCheckoutRefusal' | 'getWorkflowRunsByIds' | 'listEventsForRuns'
>;

/** The events of a failed run that `failed` on its attention entry is read from. */
export const FAILED_RUN_EVENT_TYPES = ['workflow_failed', 'node_failed'] as const;

/**
 * The node failures of `run` that a resume meets again: when a fan-out failed of its items the
 * resume runs the failed ones again, and one whose join took the failure completed. `events` hold
 * the failures of every attempt, so one of a node that has completed since is left out.
 */
function nodeFailures(run: WorkflowRun, events: readonly WorkflowEventRow[]) {
  const completed = new Set(
    readTerminalRecord(run, events)?.nodes.flatMap(node =>
      node.state === 'completed' ? [node.node_id] : []
    )
  );
  const failures = events.flatMap(event => {
    if (event.event_type !== 'node_failed') return [];
    const read = readNodeRow(run.id, event);
    return read.readable && read.record?.metadata !== undefined && !completed.has(read.record.path)
      ? [{ ...read.record, metadata: read.record.metadata }]
      : [];
  });
  return failuresNoJoinTook(failures);
}

/**
 * The limit a plain resume of `run` would only fail at again, since it keeps what the run used and the
 * workflow it started with (a child's is read again when its parent resumes, `readChildFailures`).
 * A run budget refuses on every pass, an unknown cost included. A loop that ran out of rounds
 * starts no other one, also inside another loop, whose round runs again up to it,
 * unless the resume does a step before it again (`planRerun`).
 */
function usedUpLimit(
  run: WorkflowRun,
  events: readonly WorkflowEventRow[]
): ChildLimit['limit'] | undefined {
  if (readRunStopReason(run.metadata)?.reason === 'budget_refused') return 'budget_refused';
  const outOfRounds = nodeFailures(run, events).some(
    ({ data, metadata }) =>
      metadata.node.kind === STORED_LOOP_KIND && data.failure_kind === 'max_iterations'
  );
  return outOfRounds ? 'max_iterations' : undefined;
}

/**
 * The child runs whose failure or cancel failed `run`, as its nodes last recorded them. A single
 * `workflow:` node over a cancelled child records `cancelled`, a fan-out `child_failed`.
 */
function failedChildIds(run: WorkflowRun, events: readonly WorkflowEventRow[]): string[] {
  const byNode = new Map<string, string[]>();
  for (const { path, data } of nodeFailures(run, events)) {
    if (data.failure_kind !== 'child_failed' && data.failure_kind !== 'cancelled') continue;
    // A child refused before it had a run is recorded with an empty id.
    byNode.set(path, (data.child_usage ?? []).map(usage => usage.childRunId).filter(Boolean));
  }
  return [...byNode.values()].flat();
}

interface LimitedChild {
  child: WorkflowRun;
  limit: ChildLimit['limit'];
}

interface ChildFailures {
  /** The runs that failed at a used-up limit. */
  limited: LimitedChild[];
  /** Whether one was cancelled and does not run again. */
  cancelled: boolean;
}

/**
 * What a resume of failed run `run` meets in the runs below it. It runs a child still failed
 * again, and one the fan-out path cancelled itself (`isRecoverableFanOutCancel`), and takes any
 * other as it ended. So only a failed child is at a limit or has children that count, and any
 * other cancelled one fails the resume.
 */
async function readChildFailures(
  store: FailedResumeStore,
  run: WorkflowRun,
  events: readonly WorkflowEventRow[]
): Promise<ChildFailures> {
  const ids = failedChildIds(run, events);
  if (ids.length === 0) return { limited: [], cancelled: false };
  const children = await store.getWorkflowRunsByIds(ids);
  const found: ChildFailures = {
    limited: [],
    cancelled: children.some(
      child => child.status === 'cancelled' && !isRecoverableFanOutCancel(child)
    ),
  };
  const failed = children.filter(child => child.status === 'failed');
  if (failed.length === 0) return found;
  const childEvents = await store.listEventsForRuns(
    failed.map(child => child.id),
    FAILED_RUN_EVENT_TYPES
  );
  for (const child of failed) {
    const own = childEvents.get(child.id) ?? [];
    const limit = usedUpLimit(child, own);
    if (limit !== undefined) found.limited.push({ child, limit });
    const below = await readChildFailures(store, child, own);
    found.limited.push(...below.limited);
    found.cancelled ||= below.cancelled;
  }
  return found;
}

const isInstalled = ({ child }: LimitedChild): boolean =>
  readRunDispatchMetadata(child.metadata)?.source === 'installed';

/**
 * `limited` as attention reports it, each limit once. A run whose definitions came from the
 * base branch gives its children that capture with its own checkout's changes on top, so a
 * resume reads a raised limit in the checkout; a workflow in the operator's home is read live.
 */
function childLimitsOf(run: WorkflowRun, limited: readonly LimitedChild[]): ChildLimit[] {
  const source = readWorkflowSourceState(run.metadata);
  const fromBase = source.kind === 'recorded' && source.record.definitions?.from === 'base';
  const limits = new Map<string, ChildLimit>();
  for (const each of limited) {
    const { child, limit } = each;
    const inCheckout =
      fromBase &&
      !isInstalled(each) &&
      readRunDispatchMetadata(child.metadata)?.source !== 'global';
    limits.set(`${limit} ${child.workflow_name}`, {
      workflow: child.workflow_name,
      limit,
      ...(inCheckout && run.working_path !== null ? { checkout: run.working_path } : {}),
    });
  }
  return [...limits.values()];
}

/** Why a failed run cannot be resumed here; `resumeHost` is where it can, as its item says. */
interface ResumeRefusalRead {
  resumeRefusal: FailedResumeRefusal | null;
  resumeHost?: string;
}

/**
 * Whether failed run `run` can be resumed, and the limits its children used up, which a resume
 * and a restart both meet again until they are raised. `events` are the run's
 * `FAILED_RUN_EVENT_TYPES`. A workflow that no longer loads is the first reason, then a used-up
 * limit: a restart meets both too, unless the workflow changes.
 */
export async function readFailedResume(
  store: FailedResumeStore,
  run: WorkflowRun,
  events: readonly WorkflowEventRow[]
): Promise<ResumeRefusalRead & { childLimits?: ChildLimit[] }> {
  const { limited, cancelled } = await readChildFailures(store, run, events);
  const childLimits = limited.length === 0 ? {} : { childLimits: childLimitsOf(run, limited) };
  if ((await capturedWorkflowLoadError(run)) !== undefined)
    return { resumeRefusal: 'workflow_not_loadable', ...childLimits };
  const own = usedUpLimit(run, events);
  if (own !== undefined) return { resumeRefusal: own, ...childLimits };
  // Every resume takes installed packs from the parent's capture (`resolveChildInstalledPacks`),
  // so a limit raised in one reaches only a new run.
  if (limited.some(isInstalled)) return { resumeRefusal: 'child_limit', ...childLimits };
  // Before the checks of this host: `checkout_missing` sends the resume to another one, where it
  // would fail on the cancelled sub-run too.
  if (cancelled) return { resumeRefusal: 'child_cancelled', ...childLimits };
  return { ...(await readResumeRefusal(store, run)), ...childLimits };
}

/**
 * Why a resume of failed run `run` is refused for good, or null when it is not. A refusal that
 * clears by itself (a hold, a full resource or run limit, a checkout or an item another run
 * holds) is not one: the resume stays the right command and says what it waits for. The
 * worktree's record is read before its directory, as a resume does (`resumeRunContinuation`), so
 * a removed worktree is not reported as one on another host.
 */
async function readResumeRefusal(
  store: FailedResumeStore,
  run: WorkflowRun
): Promise<ResumeRefusalRead> {
  const recorded = recordedResumeRefusal(run);
  if (recorded !== undefined) return { resumeRefusal: recorded };
  if (await store.readCheckoutRefusal(run.id)) return { resumeRefusal: 'checkout_released' };
  const source = await locateRunSource(store, run);
  switch (source.kind) {
    case 'gone':
      return { resumeRefusal: 'source_unavailable' };
    case 'other_home':
      return {
        resumeRefusal: 'other_home',
        ...(source.host === undefined ? {} : { resumeHost: source.host }),
      };
    case 'home_unknown':
      return { resumeRefusal: 'source_home_unknown' };
    case 'here':
  }
  try {
    return { resumeRefusal: isResumeCheckoutMissing(run) ? 'checkout_missing' : null };
  } catch (err) {
    // One directory this host cannot read must not fail the whole attention read. The resume
    // makes the same check and reports the error to whoever runs it.
    getLog().warn({ err, runId: run.id }, 'attention.failed_run_checkout_unreadable');
    tellOperator(
      `Whether the checkout of run ${run.id} still exists could not be checked: ${(err as Error).message}`
    );
    return { resumeRefusal: null };
  }
}
