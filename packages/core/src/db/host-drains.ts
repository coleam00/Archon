/**
 * Each host's latest drain outcome (`IResourceStartStore.recordHostDrain`): a failed drain
 * stays recorded until a later drain of the host succeeds. Only a failure, or the success
 * that ends one, writes a row, so a healthy host's frequent drains leave the table, and the
 * attention sequence it counts, untouched.
 */
import type { FailedHostDrain } from '@archon/workflows/resource-start-store';
import { getDatabase, getDialect } from './connection';
import { toIsoTimestamp } from './timestamps';

/** See `IResourceStartStore.recordHostDrain`. */
export async function recordHostDrain(input: {
  hostId: string;
  failure: { cause: string } | null;
}): Promise<void> {
  const now = getDialect().now();
  if (input.failure === null) {
    await getDatabase().query(
      `UPDATE remote_agent_host_drains SET outcome = 'ok', cause = NULL, outcome_at = ${now}
        WHERE host_id = $1 AND outcome = 'failed'`,
      [input.hostId]
    );
    return;
  }
  // A failure that repeats keeps the time the host started failing.
  await getDatabase().query(
    `INSERT INTO remote_agent_host_drains (host_id, outcome, cause, outcome_at)
     VALUES ($1, 'failed', $2, ${now})
     ON CONFLICT (host_id) DO UPDATE SET
       cause = excluded.cause,
       outcome_at = CASE WHEN remote_agent_host_drains.outcome = 'failed'
                         THEN remote_agent_host_drains.outcome_at ELSE excluded.outcome_at END,
       outcome = 'failed'`,
    [input.hostId, input.failure.cause]
  );
}

/** See `IResourceStartStore.listFailedHostDrains`. */
export async function listFailedHostDrains(): Promise<FailedHostDrain[]> {
  const result = await getDatabase().query<{
    host_id: string;
    cause: string;
    outcome_at: string | Date;
  }>(`SELECT host_id, cause, outcome_at FROM remote_agent_host_drains WHERE outcome = 'failed'`);
  return result.rows.map(row => ({
    hostId: row.host_id,
    cause: row.cause,
    failedAt: toIsoTimestamp(row.outcome_at),
  }));
}
