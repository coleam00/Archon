/**
 * The next moment the attention list changes by the clock alone, with no write to count
 * (`attention-sequence-sql.ts`). The process's attention watcher (`attention-sequence.ts`)
 * wakes its waiters then. The kinds that have one are declared in `attention-wakes.ts`; each
 * deadline comes from the rule that owns it:
 *
 * - a set of item waits goes overdue at its deadline (`nextOverdueAt`, beside
 *   `waitSetDeadline`, which `overdueWaitItems` reads);
 * - a claim's lease lapses, freeing its item (`listAttentionClaims` reads only live claims);
 * - a usage limit resets, releasing the starts it holds (`nextUsageLimitReset`, beside
 *   `pausedUsageLimits`);
 * - a start that is prepared again by itself was not prepared in time (`retryOverdueAt`, which
 *   `listStartsNotPrepared` reads).
 */
import { nextOverdueAt } from '@archon/workflows/schemas/item-wait';
import { nextUsageLimitReset } from '@archon/workflows/provider-usage-limits';
import { retryOverdueAt } from '@archon/workflows/schemas/preparation-retry';
import { listAttentionClaims } from './attention-claims';
import type { DeadlineKind } from './attention-wakes';
import { pool } from './connection';
import { listWaitingBindings } from './install-hold';
import { listOpenItemWaits } from './item-waits';
import { normalizeMetadata } from './workflow-run-normalization';

/** The earliest of the sources' next deadlines after `now`, in epoch milliseconds. */
export async function nextAttentionDeadline(now: Date): Promise<number | undefined> {
  const [waits, claims, paused, stopped] = await Promise.all([
    listOpenItemWaits(),
    listAttentionClaims(),
    pool.query<{ id: string; metadata: unknown }>(
      "SELECT id, metadata FROM remote_agent_workflow_runs WHERE status = 'paused'"
    ),
    listWaitingBindings({ stopped: true }),
  ]);
  const overdueStarts = stopped
    .flatMap(({ retry }) => (retry === null ? [] : [retryOverdueAt(retry)]))
    .filter(at => at > now.getTime());
  const leaseEnds = [...claims.values()]
    .map(claim => Date.parse(claim.leaseEnds))
    .filter(at => at > now.getTime());
  const runs = paused.rows.map(row => ({
    status: 'paused' as const,
    metadata: normalizeMetadata(row.metadata, { workflowRunId: String(row.id) }),
  }));
  const deadlines = {
    overdue_wait: nextOverdueAt(waits, now),
    ask: leaseEnds.length === 0 ? undefined : Math.min(...leaseEnds),
    usage_limited_start: nextUsageLimitReset(runs, now.getTime()),
    drain_failed: overdueStarts.length === 0 ? undefined : Math.min(...overdueStarts),
  } satisfies Record<DeadlineKind, number | undefined>;
  const candidates = Object.values(deadlines).filter(at => at !== undefined);
  return candidates.length === 0 ? undefined : Math.min(...candidates);
}
