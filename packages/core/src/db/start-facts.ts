/**
 * Facts `decideStart` reads that span the queue of a host across resources. Read inside the
 * admission lock, after the start's own resource was locked and read.
 */
import type { RunLimitFact } from '@archon/workflows/start-admission';
import { runLimitFact, type TransactionQuery } from './resource-slots';
import { readHostDecision } from './run-room';

/**
 * The run limit as a new start of `hostId` on `resource` meets it: `runLimitFact`, and while
 * the limit has room, the host's queued starts its own decision admits on other resources
 * (`ahead`), which go first.
 */
export async function newStartRunLimitFact(
  query: TransactionQuery,
  hostId: string,
  resource: string
): Promise<RunLimitFact | undefined> {
  const fact = await runLimitFact(query);
  if (fact === undefined || 'unreadable' in fact || fact.live >= fact.limit) return fact;
  const room = fact.limit - fact.live;
  const ahead = (await readHostDecision(query, hostId, room)).flatMap(verdict =>
    verdict.verdict === 'admit' && verdict.resource !== resource ? [verdict.start] : []
  );
  return { ...fact, ahead };
}
