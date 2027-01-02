import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { resumeRefusalOf } from '@archon/core/operations/workflow-operations';
import { resumeStateRefusal } from '@archon/core/operations/run-resume-refusal';
import type { RerunRequest } from '@archon/workflows/schemas/run-rerun';
import { consumeDetachedResumeReceiptRequest } from '../utils/detached-resume-receipt';
import { getLog } from './workflow-shared';

/** `continueResumedRun` from `workflow run --internal-resume-run`, on a host that executes workflows. */
export async function cliContinueResumedRun(
  runId: string,
  forgeTrustedEnv: NodeJS.ProcessEnv,
  rerun?: RerunRequest
): Promise<void> {
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  await continueResumedRun(await createCliWorkflowHost({ forgeTrustedEnv }), runId, rerun);
}

/**
 * Continue run `runId` in this process, as the owner of a resume the `runResume` operation
 * admitted: the detached child `cliContinueRun` starts (`workflow run --internal-resume-run`).
 * It checks the run again, now in the process that executes it, then continues it. When the
 * launcher asked for a receipt, it hears `ok` once the engine admits the run, or the refusal met
 * before that. `rerun` is the request to do finished steps again that the operation built.
 */
export async function continueResumedRun(
  host: WorkflowHost,
  runId: string,
  rerun?: RerunRequest
): Promise<void> {
  const receipt = consumeDetachedResumeReceiptRequest(error => {
    getLog().warn({ err: error, runId }, 'cli.detached_resume_receipt_failed');
  });
  try {
    const run = await host.operations.resumeWorkflow(runId, { kind: 'operator' }, rerun);
    // Loaded only here, so the other control commands do not load workflow execution.
    const { ownResumedRun } = await import('./workflow-resume-owner');
    await ownResumedRun(host, run, receipt, rerun);
  } catch (error) {
    const refusal = resumeRefusalOf(error);
    if (refusal !== undefined) receipt?.({ ok: false, refusal: resumeStateRefusal(refusal) });
    getLog().error({ err: error, runId }, 'cli.workflow_resume_run_failed');
    throw error;
  }
}
