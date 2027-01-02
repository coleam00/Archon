import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { closeDatabase, getDatabase, getSqliteDbPath, pool, resetDatabase } from './connection';
import { DatabaseAbsentError } from './adapters/read-only';
import { measureDatabaseStorage } from './database-storage';

const roots = trackTempRoots();
const prior = { home: process.env.ARCHON_HOME, url: process.env.DATABASE_URL };
let home: string;

beforeEach(async () => {
  home = roots(await mkdtemp(join(tmpdir(), 'database-storage-')));
  process.env.ARCHON_HOME = home;
  process.env.DATABASE_URL = '';
  resetDatabase();
});
afterEach(async () => {
  await closeDatabase();
  for (const [key, value] of [
    ['ARCHON_HOME', prior.home],
    ['DATABASE_URL', prior.url],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('a read-only open of a home with no database creates nothing', () => {
  expect(() => getDatabase({ readOnly: true })).toThrow(DatabaseAbsentError);
  expect(readdirSync(home)).toEqual([]);
});

test('counts every event row by the location of its run, and sizes the database with its write-ahead log', async () => {
  getDatabase();
  await pool.query(
    "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ('c', 'test', 'c')"
  );
  const runs = [
    ['r1', '/home/a'],
    ['r2', '/home/a'],
    ['r3', '/home/b'],
  ] as const;
  for (const [id, root] of runs)
    await pool.query(
      `INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status, metadata, output_root)
       VALUES ($1, 'c', 'w', '', 'completed', '{}', $2)`,
      [id, root]
    );
  const events = [
    ['r1', 'workflow_started'],
    ['r1', 'node_started'],
    ['r2', 'workflow_artifact'],
    ['r2', 'workflow_completed'],
    ['r3', 'node_completed'],
    ['r3', 'workflow_started'],
  ] as const;
  for (const [run, type] of events)
    await pool.query(
      "INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, data) VALUES ($1, $2, $3, '{}')",
      [crypto.randomUUID(), run, type]
    );

  const storage = await measureDatabaseStorage();
  expect(storage.events).toBe(6);
  expect(
    [...storage.eventsByOwner].sort((a, b) =>
      String(a.output_root).localeCompare(String(b.output_root))
    )
  ).toEqual([
    { output_root: '/home/a', codebase_id: null, events: 4 },
    { output_root: '/home/b', codebase_id: null, events: 2 },
  ]);
  const path = getSqliteDbPath();
  expect(storage.paths).toEqual([path, `${path}-wal`, `${path}-shm`]);
  // The writes are still in the write-ahead log, so the database file alone is not its size.
  const sizes = storage.paths.map(file => (existsSync(file) ? statSync(file).size : 0));
  expect(sizes[1]).toBeGreaterThan(0);
  expect(storage.bytes).toBe(sizes.reduce((sum, size) => sum + size, 0));
  expect(storage.orphanedArchivedEvents).toBe(0);
});

test('counts archived event rows of existing and already-deleted runs truthfully', async () => {
  getDatabase();
  await pool.query(
    "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ('c', 'test', 'c')"
  );
  for (const [id, root] of [
    ['r-live', '/home/a'],
    ['r-dead', '/home/b'],
  ] as const)
    await pool.query(
      `INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status, metadata, output_root)
       VALUES ($1, 'c', 'w', '', 'completed', '{}', $2)`,
      [id, root]
    );
  for (const [run, type] of [
    ['r-live', 'workflow_started'],
    ['r-live', 'workflow_completed'],
    ['r-dead', 'workflow_started'],
    ['r-dead', 'workflow_completed'],
    ['r-dead', 'node_completed'],
  ] as const)
    await pool.query(
      "INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, data) VALUES ($1, $2, $3, '{}')",
      [crypto.randomUUID(), run, type]
    );
  // Move one event of r-live and all 3 events of r-dead to the archive (simulating an earlier cleanup).
  await pool.query(
    "DELETE FROM remote_agent_workflow_events WHERE workflow_run_id = 'r-live' AND event_type = 'workflow_completed'"
  );
  await pool.query("DELETE FROM remote_agent_workflow_events WHERE workflow_run_id = 'r-dead'");
  await pool.query("DELETE FROM remote_agent_workflow_runs WHERE id = 'r-dead'");

  const storage = await measureDatabaseStorage();
  expect(storage.events).toBe(5);
  expect(storage.orphanedArchivedEvents).toBe(3);
  expect(storage.eventsByOwner).toContainEqual({
    output_root: '/home/a',
    codebase_id: null,
    events: 2,
  });
  expect(storage.eventsByOwner).toContainEqual({
    output_root: null,
    codebase_id: null,
    events: 3,
  });
});
