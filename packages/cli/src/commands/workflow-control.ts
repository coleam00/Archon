import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { checkedResumeCursor } from '@archon/workflows/store';
import { resumeRefusalOf } from '@archon/core/operations/workflow-operations';
import { resumeStateRefusal } from '@archon/core/operations/run-resume-refusal';
import { consumeDetachedResumeReceiptRequest } from '../utils/detached-resume-receipt';
import { getLog, resolveDiscoveryCwdForCodebase } from './workflow-shared';

/** `continueResumedRun` from `workflow run --internal-resume-run`, on a host that executes workflows. */
export async function cliContinueResumedRun(
  runId: string,
  forgeTrustedEnv: NodeJS.ProcessEnv
): Promise<void> {
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  await continueResumedRun(await createCliWorkflowHost({ forgeTrustedEnv }), runId);
}

/**
 * Continue run `runId` in this process, as the owner of a resume the `runResume` operation
 * admitted: the detached child `cliContinueRun` starts (`workflow run --internal-resume-run`).
 * It admits the run again, now in the process that executes it, then re-executes it through
 * `workflowRunCommand`, which skips its completed nodes. When the launcher asked for a receipt,
 * it hears `ok` once the engine admits the run, or the refusal met before that.
 */
export async function continueResumedRun(host: WorkflowHost, runId: string): Promise<void> {
  const receipt = consumeDetachedResumeReceiptRequest(error => {
    getLog().warn({ err: error, runId }, 'cli.detached_resume_receipt_failed');
  });
  try {
    const run = await host.operations.resumeWorkflow(runId, { kind: 'operator' });
    // Resume refuses a run with no working path; this narrows the type.
    if (!run.working_path) throw new Error(`Workflow run '${runId}' has no working path.`);
    // The codebase's source path finds the workflow even when working_path is a worktree or
    // workspace clone that does not hold the user's local (often untracked) workflow YAML.
    const discoveryCwd = run.codebase_id
      ? await resolveDiscoveryCwdForCodebase(host, runId, run.codebase_id)
      : undefined;
    // Loaded only here, so the other control commands do not load workflow execution.
    const { workflowRunCommand } = await import('./workflow-run-owned');
    await workflowRunCommand(
      host,
      run.working_path,
      run.workflow_name,
      run.user_message ?? '',
      {
        // Continue from the source this run froze, not a fresh capture of the target.
        continuationRun: run,
        continuationCursor: checkedResumeCursor(run),
        resume: true,
        codebaseId: run.codebase_id ?? undefined,
        discoveryCwd,
      },
      () => receipt?.({ ok: true })
    );
  } catch (error) {
    // The CLI's refusal text wraps the engine's refusal once (`cliResumeRefusalError`).
    const refusal =
      resumeRefusalOf(error) ?? (error instanceof Error ? resumeRefusalOf(error.cause) : undefined);
    if (refusal !== undefined) receipt?.({ ok: false, refusal: resumeStateRefusal(refusal) });
    getLog().error({ err: error, runId }, 'cli.workflow_resume_run_failed');
    throw error;
  }
}
