import { abandonOneRun, formatAbandonResult, printAbandonResult } from './workflow-run-stop';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { checkedResumeCursor } from '@archon/workflows/store';
import { CLI_WORKFLOW_SURFACE, spellResumeRunCommand } from '@archon/workflows/deps';
import { resumeRefusalOf } from '@archon/core/operations/workflow-operations';
import { resumeStateRefusal } from '@archon/core/operations/run-resume-refusal';
import { cliActor } from '../utils/calling-node';
import { consumeDetachedResumeReceiptRequest } from '../utils/detached-resume-receipt';
import { writeJsonLine } from '../utils/stdout';
import {
  getLog,
  printJsonWriteError,
  resolveDiscoveryCwdForCodebase,
  resolveRunIdArg,
} from './workflow-shared';

/**
 * Continue run `runId` in this process, as the owner of a resume the `run_resume` operation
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

/**
 * Abandon a workflow run by ID (marks it as cancelled).
 *
 * `--json` emits a structured result instead of human text. In JSON mode the
 * command never throws — lookup/state errors are reported as `{ ok: false }` so
 * a parsing agent always gets one clean JSON line.
 *
 * `runId` may be the short id printed by `workflow runs` (see resolveRunIdArg).
 */
export async function workflowAbandonCommand(
  host: WorkflowHost,
  runId: string,
  json?: boolean,
  cwd?: string
): Promise<number> {
  // The container reclaim (M2) and the live-owner stop both live in the shared
  // `abandonWorkflow` op, so EVERY surface does them — the CLI reports the outcome.
  // Keeps `--json` a clean one-line contract (no reclaim text before the payload).
  if (json) {
    try {
      const resolvedId = await resolveRunIdArg(host, runId, cwd);
      const result = await abandonOneRun(host, resolvedId);
      await writeJsonLine(formatAbandonResult(resolvedId, result));
      return 0;
    } catch (error) {
      await printJsonWriteError(runId, 'abandon', error);
      return 1;
    }
  }

  const resolvedId = await resolveRunIdArg(host, runId, cwd);
  printAbandonResult(resolvedId, await abandonOneRun(host, resolvedId));
  return 0;
}

/**
 * Ask the executor that owns a running run to pause it before its next node
 * (`pauseWorkflow`). Returns at once; the run reads `pause requested` until it pauses.
 */
export async function workflowPauseCommand(
  host: WorkflowHost,
  runId: string,
  opts: { json?: boolean; cwd?: string; as?: string }
): Promise<number> {
  const pause = async () => {
    const resolvedId = await resolveRunIdArg(host, runId, opts.cwd);
    return host.operations.pauseWorkflow(resolvedId, cliActor(opts.as), 'cli');
  };
  if (opts.json) {
    try {
      const { run, requested, alreadyRequested } = await pause();
      await writeJsonLine({
        ok: true,
        runId: run.id,
        action: 'pause',
        state: 'requested',
        alreadyRequested,
        requestedAt: requested.at,
      });
      return 0;
    } catch (error) {
      await printJsonWriteError(runId, 'pause', error);
      return 1;
    }
  }
  const { run, requested, alreadyRequested } = await pause();
  console.log(
    alreadyRequested
      ? `A pause of run ${run.id} (${run.workflow_name}) was already requested at ${requested.at}.`
      : `Pause requested for run ${run.id} (${run.workflow_name}).`
  );
  console.log(
    'It pauses before its next node starts, once the nodes running now finish; ' +
      'if no node is left, it completes instead. A paused run keeps its checkout, results, resource slot and item.'
  );
  console.log(
    `Once \`archon workflow status\` shows it paused, resume it: ${spellResumeRunCommand(CLI_WORKFLOW_SURFACE, run.id)}`
  );
  return 0;
}
