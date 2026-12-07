import type { PromisedCheckout } from '@archon/isolation/types';
import {
  readCheckoutHandoff,
  type PreparedWorkflowLaunch,
} from '@archon/workflows/schemas/resource-start';
import { readCheckoutHolders } from './isolation-env-users';
import type { TransactionQuery } from './resource-slots';

/**
 * The registered worktree of the branch a start names and who it is promised to: a start already
 * handed it, or open asks or waits that will hand it on. Null when it is promised to nobody, and
 * for a start on a hand-off, which is the promised one. Read under `lockAdmission` by both ways a
 * bound start becomes a run, its prepared binding and its queued request. It only says who holds
 * the checkout; whether the start is refused or waits is the caller's choice.
 */
export async function promisedBranch(
  query: TransactionQuery,
  launch: PreparedWorkflowLaunch
): Promise<PromisedCheckout | null> {
  const { isolation } = launch.execution;
  if (isolation.kind !== 'worktree' || !isolation.branch || readCheckoutHandoff(launch.run))
    return null;
  const { rows } = await query<{ id: string; working_path: string }>(
    `SELECT id, working_path FROM remote_agent_isolation_environments
      WHERE codebase_id = $1 AND workflow_type = 'task' AND workflow_id = $2 AND status = 'active'`,
    [launch.run.codebase_id, isolation.branch]
  );
  for (const env of rows) {
    const { holder } = await readCheckoutHolders(String(env.id), { handoffOnly: true }, query);
    if (holder) return { workingPath: env.working_path, holder };
  }
  return null;
}
