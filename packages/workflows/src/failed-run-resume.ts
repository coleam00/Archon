/**
 * Whether a failed run can be resumed from this host: the one decision every attention surface
 * reads (`failed.resumeRefusal`), made of the checks a resume itself makes and the limits it
 * would fail at again. Also the limits its `workflow:` children used up (`failed.childLimits`),
 * which a resume gets past once they are raised.
 */
import { isDeepStrictEqual } from 'node:util';
import { createLogger } from '@archon/paths';
import { composeFanOutScopeSegment } from './fan-out-identity';
import { readNodeRow } from './node-record-reader';
import {
  readRunDispatchMetadata,
  readRunStopReason,
  readWorkflowSourceState,
} from './schemas/run-metadata';
import type { WorkflowEventRow } from './schemas/workflow-event';
import type { ChildLimit, FailedResumeRefusal, WorkflowRun } from './schemas/workflow-run';
import { recordedResumeRefusal } from './schemas/workflow-run';
import { missingResumeCheckout, type IWorkflowStore } from './store';
import { recordedSourceGone } from './workflow-source';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  cachedLog ??= createLogger('workflow.attention');
  return cachedLog;
}

/** The store reads the decision needs. */
export type FailedResumeStore = Pick<
  IWorkflowStore,
  'readCheckoutRefusal' | 'getWorkflowRunsByIds' | 'listEventsForRuns'
>;

/** The events of a failed run that `failed` on its attention entry is read from. */
export const FAILED_RUN_EVENT_TYPES = ['workflow_failed', 'node_failed'] as const;

/**
 * The node failures of `run` that a resume meets again. One inside a composed fan-out counts only
 * when each fan-out around it failed of its items too: the resume then runs the failed items
 * again. A fan-out whose join took the failure completed, and a resume does not run it again.
 */
function nodeFailures(run: WorkflowRun, events: readonly WorkflowEventRow[]) {
  const failures = events.flatMap(event => {
    if (event.event_type !== 'node_failed') return [];
    const read = readNodeRow(run.id, event);
    return read.readable && read.record?.metadata !== undefined
      ? [{ step: event.step_name, data: read.record.data, execution: read.record.metadata }]
      : [];
  });
  const failedFanOuts = failures.flatMap(({ data, execution: { node, invocation } }) =>
    node.kind === 'compose_fan_out' && data.failure_kind === 'child_failed'
      ? [
          {
            segment: composeFanOutScopeSegment(node.id, invocation.loopPath),
            around: invocation.fanOutPath ?? [],
          },
        ]
      : []
  );
  return failures.filter(({ execution }) =>
    (execution.invocation.fanOutPath ?? []).every((frame, depth, path) =>
      failedFanOuts.some(
        ({ segment, around }) =>
          frame.scope.endsWith(segment) && isDeepStrictEqual(around, path.slice(0, depth))
      )
    )
  );
}

/**
 * The limit a resume of `run` would only fail at again, since it keeps what the run used and the
 * workflow it started with (a child's is read again when its parent resumes, `limitedChildren`).
 * A run budget refuses on every pass, an unknown cost included. A `loop_group` that ran out of
 * rounds starts no other one, also inside another group, whose round runs again up to it. A plain
 * `loop` starts over from round one, so a resume of it works.
 */
function usedUpLimit(
  run: WorkflowRun,
  events: readonly WorkflowEventRow[]
): ChildLimit['limit'] | undefined {
  if (readRunStopReason(run.metadata)?.reason === 'budget_refused') return 'budget_refused';
  const outOfRounds = nodeFailures(run, events).some(
    ({ data, execution }) =>
      execution.node.kind === 'loop_group' && data.failure_kind === 'max_iterations'
  );
  return outOfRounds ? 'max_iterations' : undefined;
}

/** The child runs whose failure failed `run`, as its nodes last recorded them. */
function failedChildIds(run: WorkflowRun, events: readonly WorkflowEventRow[]): string[] {
  const byNode = new Map<string | null, string[]>();
  for (const { step, data } of nodeFailures(run, events)) {
    if (data.failure_kind !== 'child_failed') continue;
    // A child refused before it had a run is recorded with an empty id.
    byNode.set(step, (data.child_usage ?? []).map(usage => usage.childRunId).filter(Boolean));
  }
  return [...byNode.values()].flat();
}

interface LimitedChild {
  child: WorkflowRun;
  limit: ChildLimit['limit'];
}

/**
 * The runs below failed run `run` that failed at a used-up limit. Only a child still failed is
 * one: a resume of its parent runs that child again, and takes any other as it ended.
 */
async function limitedChildren(
  store: FailedResumeStore,
  run: WorkflowRun,
  events: readonly WorkflowEventRow[]
): Promise<LimitedChild[]> {
  const ids = failedChildIds(run, events);
  if (ids.length === 0) return [];
  const children = (await store.getWorkflowRunsByIds(ids)).filter(
    child => child.status === 'failed'
  );
  if (children.length === 0) return [];
  const childEvents = await store.listEventsForRuns(
    children.map(child => child.id),
    FAILED_RUN_EVENT_TYPES
  );
  const found: LimitedChild[] = [];
  for (const child of children) {
    const own = childEvents.get(child.id) ?? [];
    const limit = usedUpLimit(child, own);
    if (limit !== undefined) found.push({ child, limit });
    found.push(...(await limitedChildren(store, child, own)));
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

/**
 * Whether failed run `run` can be resumed, and the limits its children used up, which a resume
 * and a restart both meet again until they are raised. `events` are the run's
 * `FAILED_RUN_EVENT_TYPES`. A used-up limit is the first reason: a restart meets it too, unless
 * the workflow changes.
 */
export async function readFailedResume(
  store: FailedResumeStore,
  run: WorkflowRun,
  events: readonly WorkflowEventRow[]
): Promise<{ resumeRefusal: FailedResumeRefusal | null; childLimits?: ChildLimit[] }> {
  const limited = await limitedChildren(store, run, events);
  const childLimits = limited.length === 0 ? {} : { childLimits: childLimitsOf(run, limited) };
  const own = usedUpLimit(run, events);
  if (own !== undefined) return { resumeRefusal: own, ...childLimits };
  // Every resume takes installed packs from the parent's capture (`resolveChildInstalledPacks`),
  // so a limit raised in one reaches only a new run.
  if (limited.some(isInstalled)) return { resumeRefusal: 'child_limit', ...childLimits };
  return { resumeRefusal: await readResumeRefusal(store, run), ...childLimits };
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
): Promise<FailedResumeRefusal | null> {
  const recorded = recordedResumeRefusal(run);
  if (recorded !== undefined) return recorded;
  if (await store.readCheckoutRefusal(run.id)) return 'checkout_released';
  if (await recordedSourceGone(run.metadata)) return 'source_unavailable';
  try {
    return missingResumeCheckout(run) ? 'checkout_missing' : null;
  } catch (err) {
    // One directory this host cannot read must not fail the whole attention read. The resume
    // makes the same check and reports the error to whoever runs it.
    getLog().warn({ err, runId: run.id }, 'attention.failed_run_checkout_unreadable');
    return null;
  }
}
