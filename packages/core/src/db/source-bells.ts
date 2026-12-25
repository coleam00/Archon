/**
 * Bells (`remote_agent_source_bells`): what a verified delivery says may have changed, for the
 * observer of its source to read now. The process that takes a delivery may not be the one
 * that observes, so the bell is stored. It is a hint: a lost one costs a wait for the poll.
 */
import { randomUUID } from 'node:crypto';
import { type SourceChange, sourceChangeSchema } from '@archon/workflows/webhook-source-plugin';
import type { SourceBell, SourceBellStore } from '../workflows/doorbell';
import { pool } from './connection';
import { sqlInList } from './sql-in-list';

/** How long a bell is kept: an observer that was away longer is covered by its poll. */
const KEEP_MS = 10 * 60 * 1000;

interface BellRow {
  source_instance_id: string;
  repo_host: string;
  repo_path: string;
  kind: string;
  name: string;
  ring_id: string;
}

/** What a change names within its repository, as one column. */
function nameOf(change: SourceChange): string {
  switch (change.kind) {
    case 'commit':
      return change.revision;
    case 'branch':
      return change.branch;
    case 'pr':
      return String(change.number);
    case 'label':
      return change.label;
    case 'opened-issues':
      return '';
  }
}

/** The field of a change its `name` column holds. */
function fieldOf(kind: string, name: string): Record<string, string | number> {
  switch (kind) {
    case 'commit':
      return { revision: name };
    case 'branch':
      return { branch: name };
    case 'pr':
      return { number: Number(name) };
    case 'label':
      return { label: name };
    default:
      return {};
  }
}

/** The change a row holds, or undefined for a kind a later binary wrote. */
function changeOf(row: BellRow): SourceChange | undefined {
  return sourceChangeSchema.safeParse({
    kind: row.kind,
    repo: { host: row.repo_host, path: row.repo_path },
    ...fieldOf(row.kind, row.name),
  }).data;
}

async function ringSourceBells(
  sourceInstanceId: string,
  changes: readonly SourceChange[]
): Promise<void> {
  const now = Date.now();
  // One statement each, in no transaction: two deliveries that ring the same bells in another
  // order cannot deadlock, and a bell rung without its sibling is still true.
  for (const change of changes)
    await pool.query(
      `INSERT INTO remote_agent_source_bells
         (source_instance_id, repo_host, repo_path, kind, name, ring_id, rung_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (source_instance_id, repo_host, repo_path, kind, name)
       DO UPDATE SET ring_id = excluded.ring_id, rung_at = excluded.rung_at`,
      [
        sourceInstanceId,
        change.repo.host,
        change.repo.path,
        change.kind,
        nameOf(change),
        randomUUID(),
        new Date(now).toISOString(),
      ]
    );
  await pool.query('DELETE FROM remote_agent_source_bells WHERE rung_at < $1', [
    new Date(now - KEEP_MS).toISOString(),
  ]);
}

async function recentSourceBells(sourceInstanceIds: readonly string[]): Promise<SourceBell[]> {
  if (sourceInstanceIds.length === 0) return [];
  const params: unknown[] = [];
  const { rows } = await pool.query<BellRow>(
    `SELECT * FROM remote_agent_source_bells
     WHERE source_instance_id IN (${sqlInList(params, sourceInstanceIds)})`,
    params
  );
  return rows.flatMap(row => {
    const change = changeOf(row);
    return change === undefined
      ? []
      : [{ sourceInstanceId: row.source_instance_id, change, ringId: row.ring_id }];
  });
}

/** The SQL-backed bells every host rings and listens to. */
export const sourceBells: SourceBellStore = { ring: ringSourceBells, recent: recentSourceBells };
