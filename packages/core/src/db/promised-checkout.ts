import { refusePromisedCheckout } from '@archon/isolation/types';
import {
  readCheckoutHandoff,
  type PreparedWorkflowLaunch,
} from '@archon/workflows/schemas/resource-start';
import { readCheckoutHolders } from './isolation-env-users';
import type { TransactionQuery } from './resource-slots';

/**
 * Refuse (`PromisedCheckoutError`) a start that names a branch whose registered worktree is
 * promised to another one: a start already handed it, or open asks or waits that will hand it
 * on. Read under `lockAdmission` by both ways a bound start becomes a run, its prepared
 * binding and its queued request, so neither inserts a run that cannot have its checkout. A
 * start on a hand-off is the promised one.
 */
export async function refusePromisedBranch(
  query: TransactionQuery,
  launch: PreparedWorkflowLaunch
): Promise<void> {
  const { isolation } = launch.execution;
  if (isolation.kind !== 'worktree' || !isolation.branch || readCheckoutHandoff(launch.run)) return;
  const { rows } = await query<{ id: string; working_path: string }>(
    `SELECT id, working_path FROM remote_agent_isolation_environments
      WHERE codebase_id = $1 AND workflow_type = 'task' AND workflow_id = $2 AND status = 'active'`,
    [launch.run.codebase_id, isolation.branch]
  );
  for (const env of rows) {
    const { holder } = await readCheckoutHolders(String(env.id), { handoffOnly: true }, query);
    refusePromisedCheckout(env.working_path, holder);
  }
}
