import { reusableCheckouts, type ReusableCheckout } from '@archon/workflows/checkout-keys';
import type { TransactionQuery } from './resource-slots';

/** Every active worktree under each branch a start can name it by (`reusableCheckouts`). */
export async function readReusableCheckouts(query: TransactionQuery): Promise<ReusableCheckout[]> {
  const { rows } = await query<
    Parameters<typeof reusableCheckouts>[0] extends Iterable<infer Row> ? Row : never
  >(
    `SELECT codebase_id, workflow_type, workflow_id, provider, branch_name, working_path
       FROM remote_agent_isolation_environments WHERE status = 'active'`
  );
  return reusableCheckouts(rows);
}
