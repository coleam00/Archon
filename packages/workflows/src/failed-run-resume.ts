/**
 * Whether a failed run can be resumed from this host: the one decision every attention surface
 * reads (`failed.resumeRefusal`), made of the checks a resume itself makes and the limits it
 * would fail at again.
 */
import { createLogger } from '@archon/paths';
import { readNodeRow } from './node-record-reader';
import { readRunStopReason } from './schemas/run-metadata';
import type { WorkflowEventRow } from './schemas/workflow-event';
import type { FailedResumeRefusal, WorkflowRun } from './schemas/workflow-run';
import { recordedResumeRefusal } from './schemas/workflow-run';
import { missingResumeCheckout, type IWorkflowStore } from './store';
import { recordedSourceGone } from './workflow-source';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  cachedLog ??= createLogger('workflow.attention');
  return cachedLog;
}

/** The events of a failed run that `failed` on its attention entry is read from. */
export const FAILED_RUN_EVENT_TYPES = ['workflow_failed', 'node_failed'] as const;

/**
 * The limit a resume of `run` would only fail at again, since it keeps the workflow the run
 * started with and what the run used. A run budget refuses on every pass, an unknown cost
 * included. A `loop_group` that ran out of rounds starts no other one, also inside another
 * group, whose round runs again up to it. A plain `loop` starts over from round one, so a
 * resume of it works. A group in a composed fan-out is left out: its join may absorb the failure.
 */
function usedUpLimit(
  run: WorkflowRun,
  events: readonly WorkflowEventRow[]
): 'budget_refused' | 'max_iterations' | undefined {
  if (readRunStopReason(run.metadata)?.reason === 'budget_refused') return 'budget_refused';
  const outOfRounds = events.some(event => {
    if (event.event_type !== 'node_failed') return false;
    const read = readNodeRow(run.id, event);
    if (!read.readable || read.record?.data.failure_kind !== 'max_iterations') return false;
    const execution = read.record.metadata;
    return (
      execution?.node.kind === 'loop_group' && (execution.invocation.fanOutPath ?? []).length === 0
    );
  });
  return outOfRounds ? 'max_iterations' : undefined;
}

/**
 * Why a resume of failed run `run` is refused for good, or null when it is not. A refusal that
 * clears by itself (a hold, a full resource or run limit, a checkout or an item another run
 * holds) is not one: the resume stays the right command and says what it waits for. `events`
 * are the run's `FAILED_RUN_EVENT_TYPES`. A used-up limit comes first: a restart meets it too,
 * unless the workflow changes. The worktree's record is read before its directory, as a resume
 * does (`resumeRunContinuation`), so a removed worktree is not reported as one on another host.
 */
export async function readFailedResumeRefusal(
  store: Pick<IWorkflowStore, 'readCheckoutRefusal'>,
  run: WorkflowRun,
  events: readonly WorkflowEventRow[]
): Promise<FailedResumeRefusal | null> {
  const limit = usedUpLimit(run, events);
  if (limit !== undefined) return limit;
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
