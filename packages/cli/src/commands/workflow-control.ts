import {
  abandonOneRun,
  cancelOneRun,
  cancelResultPayload,
  formatAbandonResult,
  printAbandonResult,
  printCancelResult,
} from './workflow-run-stop';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { assertResumeCheckoutExists, checkedResumeCursor } from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { resumeRefusalOf } from '@archon/core/operations/workflow-operations';
import { cliActor } from '../utils/calling-node';
import { writeJsonLine } from '../utils/stdout';
import {
  getLog,
  printJsonWriteError,
  resolveDiscoveryCwdForCodebase,
  resolveRunIdArg,
  cliResumeRefusalError,
} from './workflow-shared';
import { runDetachedResume } from './workflow-detach';

/**
 * Resume a workflow run by ID: a failed or paused one, or a running one whose owner is
 * gone (`resumeWorkflow` decides). `workflowRunCommand` continues exactly this run and
 * skips its already-completed nodes.
 *
 * `runId` may be the short id printed by `workflow runs` (see resolveRunIdArg).
 */
export async function workflowResumeCommand(
  host: WorkflowHost,
  runId: string,
  json?: boolean,
  cwd?: string,
  detach?: boolean
): Promise<number> {
  // --detach and --json answer before admission: refuse first what it would, or they ack a
  // resume nobody reads the refusal of. A released checkout's refusal names the restart.
  const continuable = async (run: WorkflowRun): Promise<WorkflowRun> => {
    const released = await host.deps.store.readCheckoutRefusal(run.id);
    if (released) throw released;
    if (!run.working_path) throw new Error(`Workflow run '${run.id}' has no working path.`);
    assertResumeCheckoutExists(run);
    return run;
  };
  const resumeWorkflowOp = (id: string): Promise<WorkflowRun> =>
    host.operations.resumeWorkflow(id, { kind: 'operator' }).catch((error: unknown) => {
      const refusal = resumeRefusalOf(error);
      throw refusal === undefined ? error : cliResumeRefusalError(refusal, error);
    });

  // --detach: validate read-only (resumeWorkflowOp checks the run is resumable),
  // then let a detached child re-invoke the blocking resume and own all mutation
  // + execution, so a reaped launching shell can't wedge the run mid-resume.
  // Composes with --json (structured ack; nothing executes here).
  if (detach) {
    const resolvedId = await resolveRunIdArg(host, runId, cwd);
    return runDetachedResume(resolvedId, json, cwd, async () =>
      continuable(await resumeWorkflowOp(resolvedId))
    );
  }

  // JSON mode is a non-blocking control-plane ack: validate the run is resumable
  // and report its state, but do NOT re-execute the workflow inline (execution
  // streams workflow output to stdout, which would corrupt the JSON contract).
  // To actually execute a resumable run, use the blocking `resume` (no --json,
  // run as a background task) or `resume <run-id> --detach`.
  if (json) {
    try {
      const resolvedId = await resolveRunIdArg(host, runId, cwd);
      const run = await continuable(await resumeWorkflowOp(resolvedId));
      await writeJsonLine({
        ok: true,
        runId: resolvedId,
        action: 'resume',
        executed: false,
        status: run.status,
        workflowName: run.workflow_name,
        workingPath: run.working_path,
      });
    } catch (error) {
      await printJsonWriteError(runId, 'resume', error);
      return 1;
    }
    return 0;
  }

  const resolvedId = await resolveRunIdArg(host, runId, cwd);
  const run = await resumeWorkflowOp(resolvedId);
  // Resume refuses a run with no working path; this narrows the type.
  if (!run.working_path) throw new Error(`Workflow run '${resolvedId}' has no working path.`);
  console.log(`Resuming workflow: ${run.workflow_name}`);
  console.log(`Path: ${run.working_path}`);
  console.log('');

  // Use the codebase's source path for workflow YAML discovery so the file is
  // found even when working_path is a worktree or workspace clone that does
  // not contain the user's local (often untracked) workflow YAML.
  const discoveryCwd = run.codebase_id
    ? await resolveDiscoveryCwdForCodebase(host, resolvedId, run.codebase_id)
    : undefined;

  // Re-execute this run via workflowRunCommand; it skips already-completed nodes.
  // Loaded only when a control command continues the run inline, so the others do not
  // load workflow execution and discovery.
  const { workflowRunCommand } = await import('./workflow-run-owned');
  try {
    await workflowRunCommand(host, run.working_path, run.workflow_name, run.user_message ?? '', {
      // Continue from the source this run froze, not a fresh capture of the target.
      continuationRun: run,
      continuationCursor: checkedResumeCursor(run),
      resume: true,
      codebaseId: run.codebase_id ?? undefined,
      discoveryCwd,
    });
  } catch (error) {
    const err = error as Error;
    getLog().error(
      { err, runId: resolvedId, workflowName: run.workflow_name },
      'cli.workflow_resume_run_failed'
    );
    throw new Error(`Failed to resume workflow '${run.workflow_name}': ${err.message}`, {
      cause: err,
    });
  }
  return 0;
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
 * Cancel a pending or running run through the shared `cancelWorkflow` op.
 *
 * A pending run no process is starting is recorded `cancelled` before it starts. For a
 * running run, ordering is the contract: prove the live exact-run owner, terminate its process
 * tree, then record `cancelled`. An unreachable owner never falls back to a DB-only
 * transition — the refusal points at `abandon` for an orphan the operator has verified.
 */
export async function workflowCancelCommand(
  host: WorkflowHost,
  runId: string,
  json?: boolean,
  cwd?: string
): Promise<number> {
  if (json) {
    try {
      const resolvedId = await resolveRunIdArg(host, runId, cwd);
      await writeJsonLine(cancelResultPayload(resolvedId, await cancelOneRun(host, resolvedId)));
      return 0;
    } catch (error) {
      await printJsonWriteError(runId, 'cancel', error);
      return 1;
    }
  }

  const resolvedId = await resolveRunIdArg(host, runId, cwd);
  printCancelResult(resolvedId, await cancelOneRun(host, resolvedId));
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
    `Once \`archon workflow status\` shows it paused, resume it: archon workflow resume ${run.id}`
  );
  return 0;
}
