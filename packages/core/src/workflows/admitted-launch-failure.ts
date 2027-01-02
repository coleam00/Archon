/**
 * Record an admitted resource start's launch failure (`launch_failed`) and observe the merge
 * of its item's change when the run's configuration was already prepared. Runs in the
 * project's checkout (`cwd`), since a launch can fail before a worktree exists.
 */
import { observeItemMerge } from '@archon/workflows/item-merge-observe';
import { runForgeCliContext } from '@archon/workflows/run-forge-access';
import type { PreparedRunAiConfiguration } from '@archon/workflows/run-preflight';
import { RunPreflightRefusedError } from '@archon/workflows/run-preflight-refusal';
import { storedProblem } from '@archon/workflows/schemas/binding-refusal';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { requireTerminalStatusWrite } from '@archon/workflows/terminal-status-write';
import type { Codebase } from '../schemas/codebase';
import { BaseChangedRefusedError } from './binding-definitions';
import type { WorkflowHost } from './host-store';

export interface LaunchMergeObserveContext {
  run: WorkflowRun;
  codebase: Codebase;
  preparedAi: PreparedRunAiConfiguration;
  cwd: string;
}

/**
 * The longest error a failed launch records. A failed `worktree.postCreate` command holds up to
 * 2000 characters each of its stderr and its stdout, which `workflow get` shows whole.
 */
const LAUNCH_ERROR_MAX_LENGTH = 6000;

/**
 * Mark a still-pending admitted run failed as `launch_failed`, with the error masked and cut
 * (`storedProblem`), and, once written, observe its item's merge using the run's prepared GitHub credential and registered repository URL.
 * Returns the failure result when a preflight refusal caused the failure; undefined otherwise.
 */
export async function recordAdmittedLaunchFailure(
  deps: WorkflowHost['deps'],
  runId: string,
  error: unknown,
  prepared: LaunchMergeObserveContext | undefined
): Promise<WorkflowExecutionResult | undefined> {
  const message = storedProblem(
    error instanceof Error ? error.message : String(error),
    LAUNCH_ERROR_MAX_LENGTH
  );
  const preflightRefusal = error instanceof RunPreflightRefusedError;
  const failure = {
    pendingOnly: true,
    exitReason: 'launch_failed',
    preflightRefusal,
    baseChanged: error instanceof BaseChangedRefusedError,
  } as const;
  const { failed } = await requireTerminalStatusWrite(
    deps.store.failWorkflowRun(runId, message, failure),
    { workflowRunId: runId, site: 'resource_start.launch_failed', failure: error }
  );
  if (failed && prepared) {
    await observeItemMerge(
      deps.store,
      prepared.run,
      async () => {
        const context = await runForgeCliContext(deps, prepared.preparedAi, {
          cwd: prepared.cwd,
          codebaseId: prepared.codebase.id,
        });
        if ('reason' in context) return { unavailable: context.message };
        return {
          ...context,
          env: { ...context.env, WORKFLOW_ID: prepared.run.id },
        };
      },
      undefined,
      { remote: async () => prepared.codebase.repository_url }
    );
  }
  return failed && preflightRefusal
    ? { success: false, workflowRunId: runId, error: message }
    : undefined;
}
