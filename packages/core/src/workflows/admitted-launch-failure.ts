/**
 * Record an admitted resource start's launch failure (`launch_failed`) and observe the merge
 * of its item's change when the run's configuration was already prepared. Runs in the
 * project's checkout (`cwd`), since a failed launch never produced a worktree.
 */
import { observeItemMerge } from '@archon/workflows/item-merge-observe';
import { runForgeCliContext } from '@archon/workflows/run-forge-access';
import {
  isRunPreflightRefusal,
  type PreparedRunAiConfiguration,
} from '@archon/workflows/run-preflight';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { requireTerminalStatusWrite } from '@archon/workflows/terminal-status-write';
import type { Codebase } from '../schemas/codebase';
import type { WorkflowHost } from './host-store';

export interface LaunchMergeObserveContext {
  run: WorkflowRun;
  codebase: Codebase;
  preparedAi: PreparedRunAiConfiguration;
  cwd: string;
}

/**
 * Mark a still-pending admitted run failed as `launch_failed` and, once written, observe its
 * item's merge using the run's prepared GitHub credential and registered repository URL.
 * Returns the failure result when a preflight refusal caused the failure; undefined otherwise.
 */
export async function recordAdmittedLaunchFailure(
  deps: WorkflowHost['deps'],
  runId: string,
  error: unknown,
  prepared: LaunchMergeObserveContext | undefined
): Promise<WorkflowExecutionResult | undefined> {
  const message = error instanceof Error ? error.message : String(error);
  const preflightRefusal = isRunPreflightRefusal(error);
  const failure = { pendingOnly: true, exitReason: 'launch_failed', preflightRefusal } as const;
  const { failed } = await requireTerminalStatusWrite(
    deps.store.failWorkflowRun(runId, message, failure),
    { workflowRunId: runId, site: 'resource_start.launch_failed', failure: error }
  );
  if (failed && prepared && prepared.run.item_id !== null) {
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
