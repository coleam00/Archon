/**
 * Which process observes a host's attention (`remote_agent_attention_observers`), and what it
 * last observed. One row per host, held while its lease runs, as a claim is
 * (`attention-claims.ts`): a lapsed lease is taken over, the holder renews its own, and
 * another holder's live lease stands. `observed` is a digest of the observation, kept with the
 * row so a new holder that sees what the last one saw wakes nobody.
 *
 * The table is not counted by the attention sequence's triggers: no attention reader reads
 * it. A changed observation advances the sequence itself, in the transaction that records it.
 */
import { getDatabase } from './connection';
import { ATTENTION_SEQUENCE_ADVANCE_SQL } from './adapters/attention-sequence-sql';

export interface AttentionObserverLease {
  hostId: string;
  holder: string;
}

/**
 * Take, take over or renew the host's lease for `leaseMs` from now, in one conditional write:
 * a lapsed lease is taken over, the holder renews its own, and with `takeOverFrom`, that
 * exact holder's lease is taken even while it runs (its process is gone). Returns the holder
 * afterwards: `holder` when it holds the lease, otherwise the one whose lease stands.
 */
export async function takeAttentionObserverLease({
  hostId,
  holder,
  leaseMs,
  takeOverFrom = null,
}: AttentionObserverLease & { leaseMs: number; takeOverFrom?: string | null }): Promise<string> {
  const db = getDatabase();
  const now = new Date();
  const taken = await db.query(
    `INSERT INTO remote_agent_attention_observers (host_id, holder, lease_ends_at, observed)
     VALUES ($1, $2, $3, NULL)
     ON CONFLICT (host_id) DO UPDATE SET holder = excluded.holder, lease_ends_at = excluded.lease_ends_at
     WHERE remote_agent_attention_observers.lease_ends_at <= $4
        OR remote_agent_attention_observers.holder = excluded.holder
        OR remote_agent_attention_observers.holder = $5
     RETURNING host_id`,
    [
      hostId,
      holder,
      new Date(now.getTime() + leaseMs).toISOString(),
      now.toISOString(),
      takeOverFrom,
    ]
  );
  if (taken.rows.length > 0) return holder;
  const standing = await db.query<{ holder: string }>(
    'SELECT holder FROM remote_agent_attention_observers WHERE host_id = $1',
    [hostId]
  );
  const current = standing.rows[0]?.holder;
  // Rows are never deleted, so the write that kept the row leaves it to read.
  if (current === undefined) throw new Error(`No attention observer lease for host ${hostId}`);
  return current;
}

/** End `holder`'s lease now, so the next contender takes it at once; nothing when it holds none. */
export async function releaseAttentionObserverLease({
  hostId,
  holder,
}: AttentionObserverLease): Promise<void> {
  await getDatabase().query(
    `UPDATE remote_agent_attention_observers SET lease_ends_at = $3
     WHERE host_id = $1 AND holder = $2`,
    [hostId, holder, new Date(0).toISOString()]
  );
}

/**
 * Record what `holder` observed on its host. When it differs from what the row holds, the
 * same transaction advances the attention sequence and the result is true. A holder that no
 * longer holds the row writes nothing.
 */
export function recordAttentionObservation({
  hostId,
  holder,
  observed,
}: AttentionObserverLease & { observed: string }): Promise<boolean> {
  const db = getDatabase();
  return db.withTransaction(async query => {
    const changed = await query(
      `UPDATE remote_agent_attention_observers SET observed = $3
       WHERE host_id = $1 AND holder = $2 AND (observed IS NULL OR observed <> $3)`,
      [hostId, holder, observed]
    );
    if (changed.rowCount === 0) return false;
    await query(ATTENTION_SEQUENCE_ADVANCE_SQL[db.dialect]);
    return true;
  });
}
