/**
 * Whether a failed run can be resumed from this host: the one decision every attention surface
 * reads (`failed.resumeRefusal`), made of the checks a resume itself makes.
 */
import { createLogger } from '@archon/paths';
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

/**
 * Why a resume of failed run `run` is refused for good, or null when it is not. A refusal that
 * clears by itself (a hold, a full resource or run limit, a checkout or an item another run
 * holds) is not one: the resume stays the right command and says what it waits for. The
 * worktree's record is read before its directory, as a resume does
 * (`resumeRunContinuation`), so a removed worktree is not reported as one on another host.
 */
export async function readFailedResumeRefusal(
  store: Pick<IWorkflowStore, 'readCheckoutRefusal'>,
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
