import * as isolationEnvDb from '@archon/core/db/isolation-environments';
import * as workflowEventDb from '@archon/core/db/workflow-events';
import type { DashboardWorkflowRun } from '@archon/core/schemas/workflow-run';
import {
  ISOLATION_ENV_ID_METADATA_KEY,
  readOwnedWorktree,
  readRunDispatchMetadata,
} from '@archon/workflows/schemas/run-metadata';
import { boundedMessageText, type RunProgress } from '@archon/workflows/schemas/run-progress';
import { NODE_STATE_EVENT_TYPES } from '@archon/workflows/store';
import { buildRunSteps } from '@archon/workflows/terminal-record';
import { getLog } from './api-route-kit';

/**
 * A container run and a child run name their environment under the isolation key; a run
 * that owns its worktree names it in its ownership proof.
 */
async function readRunBranch(run: DashboardWorkflowRun): Promise<string | null> {
  const recorded = run.metadata[ISOLATION_ENV_ID_METADATA_KEY];
  const environmentId =
    typeof recorded === 'string' ? recorded : readOwnedWorktree(run.metadata)?.envId;
  if (environmentId === undefined) return null;
  return (await isolationEnvDb.getById(environmentId))?.branch_name ?? null;
}

/**
 * A run's steps, or null when its node rows cannot be read at all (the read itself failed). The
 * rows come as stored (`listUsageHistories`), so the engine's reader (`readNodeRow`) decides
 * what a damaged row means, as for every other run view: data that is not JSON and a record
 * that fails its check both show the node as failed with its outcome unknown. One run whose
 * read fails must not blank the list: it is served without progress, and its card renders
 * without a strip.
 */
async function readRunSteps(
  run: DashboardWorkflowRun
): Promise<ReturnType<typeof buildRunSteps> | null> {
  try {
    const rows = await workflowEventDb.listUsageHistories([run.id], NODE_STATE_EVENT_TYPES);
    return buildRunSteps(run, rows.get(run.id) ?? []);
  } catch (error) {
    // The reason by its class only: a reader's message can quote what it rejected, and event
    // data can hold what a person or an agent wrote. The run id locates it.
    getLog().error(
      { runId: run.id, reason: error instanceof Error ? error.name : typeof error },
      'dashboard_run_progress_failed'
    );
    return null;
  }
}

function laterOf(left: Date | null, right: Date | null): Date | null {
  if (left === null || right === null) return left ?? right;
  return left > right ? left : right;
}

/**
 * The progress of each listed run that is running or paused, by run id; other runs have
 * no entry. Node records and the last message are read per run, so one damaged run fails
 * only its own read; the rest are batched. Nothing is read when the page holds no active run.
 */
export async function readDashboardRunProgress(
  runs: readonly DashboardWorkflowRun[]
): Promise<Map<string, RunProgress | null>> {
  const active = runs.filter(run => run.status === 'running' || run.status === 'paused');
  if (active.length === 0) return new Map();
  const ids = active.map(run => run.id);
  const [stepsByRun, eventTimes, messages, branches] = await Promise.all([
    Promise.all(active.map(readRunSteps)),
    workflowEventDb.listLatestEventTimes(ids),
    workflowEventDb.listLatestAgentMessages(ids),
    Promise.all(active.map(readRunBranch)),
  ]);
  return new Map(
    active.map((run, index): [string, RunProgress | null] => {
      const steps = stepsByRun[index] ?? null;
      if (steps === null) return [run.id, null];
      const message = messages.get(run.id) ?? null;
      const baseBranch = readRunDispatchMetadata(run.metadata)?.base_branch;
      return [
        run.id,
        {
          ...steps,
          last_observed_at:
            laterOf(run.last_activity_at, eventTimes.get(run.id) ?? null)?.toISOString() ?? null,
          last_message:
            message === null
              ? null
              : {
                  node_id: message.stepName,
                  at: message.observedAt,
                  ...boundedMessageText(message.text),
                },
          branch: branches[index] ?? null,
          base_branch: baseBranch === undefined || baseBranch === '' ? null : baseBranch,
        },
      ];
    })
  );
}
