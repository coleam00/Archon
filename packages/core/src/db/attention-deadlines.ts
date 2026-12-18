/**
 * The next moment the attention list changes by the clock alone, with no write to count
 * (`attention-sequence-sql.ts`). The process's attention watcher (`attention-sequence.ts`)
 * wakes its waiters then. This is the one list of such sources; each deadline comes from the
 * rule that owns it:
 *
 * - a set of item waits goes overdue at its deadline (`nextOverdueAt`, beside
 *   `waitSetDeadline`, which `overdueWaitItems` reads);
 * - a claim's lease lapses, freeing its item (`listAttentionClaims` reads only live claims);
 * - a usage limit resets, releasing the starts it holds (`nextUsageLimitReset`, beside
 *   `pausedUsageLimits`).
 *
 * A stalled run and a run's own usage-limit item reach waiters by writes the sequence counts
 * (`setToolCallAttention`, the run's resume). Kinds a process observes rather than reads, such
 * as a missing waker or a lost owner, are not here.
 */
import { nextOverdueAt } from '@archon/workflows/schemas/item-wait';
import { nextUsageLimitReset } from '@archon/workflows/provider-usage-limits';
import { listAttentionClaims } from './attention-claims';
import { pool } from './connection';
import { listOpenItemWaits } from './item-waits';
import { normalizeMetadata } from './workflow-run-normalization';

/** The earliest of the sources' next deadlines after `now`, in epoch milliseconds. */
export async function nextAttentionDeadline(now: Date): Promise<number | undefined> {
  const [waits, claims, paused] = await Promise.all([
    listOpenItemWaits(),
    listAttentionClaims(),
    pool.query<{ id: string; metadata: unknown }>(
      "SELECT id, metadata FROM remote_agent_workflow_runs WHERE status = 'paused'"
    ),
  ]);
  const leaseEnds = [...claims.values()]
    .map(claim => Date.parse(claim.leaseEnds))
    .filter(at => at > now.getTime());
  const runs = paused.rows.map(row => ({
    status: 'paused' as const,
    metadata: normalizeMetadata(row.metadata, { workflowRunId: String(row.id) }),
  }));
  const candidates = [
    nextOverdueAt(waits, now),
    ...leaseEnds,
    nextUsageLimitReset(runs, now.getTime()),
  ].filter((at): at is number => at !== undefined);
  return candidates.length === 0 ? undefined : Math.min(...candidates);
}
