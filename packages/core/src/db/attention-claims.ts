/**
 * Claims on attention items (`remote_agent_attention_claims`): one row per claimed ref, held
 * while its lease runs. Every read compares the lease with now, so a lapsed claim frees its
 * item with no process acting; a later claim write prunes lapsed rows. The answer writes call
 * `claimBlockingIn` inside their own transaction, so an answer and a claim never both pass.
 */
import {
  claimBlocks,
  sameClaimHolder,
  type AttentionClaim,
  type ClaimHolder,
  type IAttentionClaimStore,
} from '@archon/workflows/schemas/attention-claim';
import { getDatabase, getDatabaseType, pool } from './connection';
import type { TransactionQuery } from './resource-slots';
import { answererColumns, answererRead } from './item-act';
import { sqlInList } from './sql-in-list';
import { toIsoTimestamp } from './timestamps';

interface ClaimRow {
  ref: string;
  by_declared: string | null;
  by_user_id: string | null;
  by_proof: string | null;
  lease_ends_at: string | Date;
}

/**
 * A binary from before `by_proof` renews or takes over a claim and leaves the previous
 * `by_proof`, so while it shares the database its `--as` claim can read as proved by a token.
 * The proof is attribution: holding compares names only (`sameClaimHolder`).
 */
function claimOf(row: ClaimRow): AttentionClaim {
  return {
    ...answererRead(row.by_declared, row.by_user_id, row.by_proof),
    leaseEnds: toIsoTimestamp(row.lease_ends_at),
  };
}

/**
 * The claim on `ref` whose lease runs at `now`, with its row locked on PostgreSQL until the
 * transaction ends. SQLite has one writer, taken at the transaction's start.
 */
async function liveClaimIn(
  query: TransactionQuery,
  ref: string,
  now: Date
): Promise<AttentionClaim | undefined> {
  const lock = getDatabaseType() === 'postgresql' ? ' FOR UPDATE' : '';
  const found = await query<ClaimRow>(
    `SELECT * FROM remote_agent_attention_claims WHERE ref = $1${lock}`,
    [ref]
  );
  const row = found.rows[0];
  if (row === undefined) return undefined;
  const claim = claimOf(row);
  return Date.parse(claim.leaseEnds) > now.getTime() ? claim : undefined;
}

/**
 * Inside an answer's transaction: the claim on `ref` that keeps `by` from answering, if any.
 * The answer write takes its own record's lock first and the claim row second; a claim write
 * takes only claim rows, so the two cannot deadlock.
 */
export async function claimBlockingIn(
  query: TransactionQuery,
  ref: string,
  by: ClaimHolder
): Promise<AttentionClaim | undefined> {
  const claim = await liveClaimIn(query, ref, new Date());
  return claimBlocks(claim, by) ? claim : undefined;
}

export const listAttentionClaims: IAttentionClaimStore['listAttentionClaims'] = async refs => {
  if (refs?.length === 0) return new Map();
  const params: unknown[] = [new Date().toISOString()];
  const named = refs === undefined ? '' : ` AND ref IN (${sqlInList(params, refs)})`;
  const result = await pool.query<ClaimRow>(
    `SELECT * FROM remote_agent_attention_claims WHERE lease_ends_at > $1${named}`,
    params
  );
  return new Map(result.rows.map(row => [row.ref, claimOf(row)]));
};

export const claimAttentionItem: IAttentionClaimStore['claimAttentionItem'] = ({
  ref,
  by,
  byProof,
  leaseMs,
}) =>
  getDatabase().withTransaction(async query => {
    const now = new Date();
    const claim: AttentionClaim = {
      by,
      byProof,
      leaseEnds: new Date(now.getTime() + leaseMs).toISOString(),
    };
    // PostgreSQL skips a lapsed row another transaction holds, so two claim writes pruning
    // the same rows never wait on each other.
    const lapsed =
      getDatabaseType() === 'postgresql'
        ? `ref IN (SELECT ref FROM remote_agent_attention_claims
             WHERE lease_ends_at <= $1 AND ref <> $2 FOR UPDATE SKIP LOCKED)`
        : 'lease_ends_at <= $1 AND ref <> $2';
    await query(`DELETE FROM remote_agent_attention_claims WHERE ${lapsed}`, [
      now.toISOString(),
      ref,
    ]);
    const values = [ref, ...answererColumns(claim), claim.leaseEnds];
    const inserted = await query(
      `INSERT INTO remote_agent_attention_claims (ref, by_declared, by_user_id, by_proof, lease_ends_at)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (ref) DO NOTHING RETURNING ref`,
      values
    );
    if (inserted.rows.length > 0) return { kind: 'claimed', claim, renewed: false };
    // The row exists: someone else's live claim stands, a lapsed one is taken over, and the
    // holder's own is renewed from now.
    const held = await liveClaimIn(query, ref, now);
    if (held !== undefined && !sameClaimHolder(held.by, by)) return { kind: 'held', claim: held };
    await query(
      `UPDATE remote_agent_attention_claims
       SET by_declared = $2, by_user_id = $3, by_proof = $4, lease_ends_at = $5 WHERE ref = $1`,
      values
    );
    return { kind: 'claimed', claim, renewed: held !== undefined };
  });

export const releaseAttentionClaim: IAttentionClaimStore['releaseAttentionClaim'] = ({ ref, by }) =>
  getDatabase().withTransaction(async query => {
    const held = await liveClaimIn(query, ref, new Date());
    if (held === undefined) return { kind: 'not_held' };
    if (!sameClaimHolder(held.by, by)) return { kind: 'held', claim: held };
    await query('DELETE FROM remote_agent_attention_claims WHERE ref = $1', [ref]);
    return { kind: 'released' };
  });
