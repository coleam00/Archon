// @archon-test-isolated
/**
 * Integration test: every writer of a metadata column warns once when it replaces a stored
 * value that is not an object, against a REAL bun:sqlite database.
 *
 * `jsonMerge` coerces SQL NULL, JSON null, an array, a scalar or text that does not parse to
 * `{}` before merging, so the old value is lost. `mergeMetadata` (metadata-merge.ts) is the one
 * owner of the warning for the runs, isolation environments and item stops. A write is told
 * apart from a read by `action: 'replaced'`, and a write that does not land logs nothing.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeTempTree } from '@archon/paths/test-utils';
import { getLogLevel, setLogLevel, setLogSink } from '@archon/paths';
import { RunLimitError } from '@archon/workflows/store';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { createWorkflowStore } from '../workflows/store-adapter';
import { create, updateMetadata } from './isolation-environments';
import { changeHandOffIncomplete } from './item-stops';

// The real logger, serialized as it would be written. Warnings are enabled before any child
// logger exists, whatever LOG_LEVEL the run inherited.
const logLines: string[] = [];
const inheritedLogLevel = getLogLevel();
setLogLevel('info');
setLogSink(line => logLines.push(line));
afterAll(() => {
  setLogSink(undefined);
  setLogLevel(inheritedLogLevel);
});

const CODEBASE_ID = '44444444-4444-4444-8444-444444444444';
const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
let root = '';
const store = createWorkflowStore();

/** The metadata warnings logged since the last call, as `{ msg, action?, ... }` records. */
function metadataWarnings(): Record<string, unknown>[] {
  const lines = logLines.splice(0);
  return lines
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(entry => entry.msg === 'db.metadata_not_object');
}

const replaced = (key: 'workflowRunId' | 'envId', id: string) =>
  expect.objectContaining({ [key]: id, action: 'replaced' });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-metadata-replacement-'));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  resetDatabase();
  await getDatabase().query(
    `INSERT INTO remote_agent_codebases (id, name, default_cwd, ai_assistant_type) VALUES ($1, 'test', '/tmp/test', 'claude')`,
    [CODEBASE_ID]
  );
  logLines.length = 0;
});

afterEach(async () => {
  await closeDatabase();
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await removeTempTree(root);
});

async function setRunMetadata(id: string, stored: string | null): Promise<void> {
  await getDatabase().query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
    stored,
    id,
  ]);
}

async function storedRunMetadata(id: string): Promise<unknown> {
  const { rows } = await getDatabase().query<{ metadata: string | null }>(
    'SELECT metadata FROM remote_agent_workflow_runs WHERE id = $1',
    [id]
  );
  return rows[0]?.metadata;
}

const hand = () =>
  store.createWorkflowRun({ id: crypto.randomUUID(), workflow_name: 'test', user_message: '' });

// Stored values that are not objects, and the object a patch leaves behind.
const NOT_OBJECTS: string[] = ['[1]', '7', 'not json'];

describe('a metadata write that replaces a value that is not an object warns', () => {
  test.each(NOT_OBJECTS)('a run update over %p warns once as a replacement', async stored => {
    const run = await hand();
    await setRunMetadata(run.id, stored);

    await store.updateWorkflowRun(run.id, { metadata: { a: 1 } });

    const warnings = metadataWarnings();
    expect(warnings).toEqual([replaced('workflowRunId', run.id)]);
    expect(JSON.parse((await storedRunMetadata(run.id)) as string)).toEqual({ a: 1 });
  });

  test.each(NOT_OBJECTS)(
    'an isolation environment update over %p warns with its id',
    async stored => {
      const env = await create({
        codebase_id: CODEBASE_ID,
        workflow_type: 'task',
        workflow_id: `wf-${stored}`,
        provider: 'container',
        working_path: '/tmp/test',
        branch_name: '' as never,
        metadata: { containerName: 'c' },
      });
      await getDatabase().query(
        'UPDATE remote_agent_isolation_environments SET metadata = $1 WHERE id = $2',
        [stored, env.id]
      );
      logLines.length = 0;

      await updateMetadata(env.id, { a: 1 });

      expect(metadataWarnings()).toEqual([replaced('envId', env.id)]);
    }
  );

  test.each(NOT_OBJECTS)('an item stop written over %p warns as a replacement', async stored => {
    const itemId = crypto.randomUUID();
    await getDatabase().query(
      "INSERT INTO remote_agent_items (id, project_key, key) VALUES ($1, 'acme/web', 'issue-1')",
      [itemId]
    );
    const run = await hand();
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed', item_id = $1 WHERE id = $2",
      [itemId, run.id]
    );
    await setRunMetadata(run.id, stored);
    logLines.length = 0;

    await getDatabase().withTransaction(query =>
      changeHandOffIncomplete(query, run.id, new Set(), [{ file: 'a.yaml', reason: 'r', fix: 'f' }])
    );

    const warnings = metadataWarnings();
    expect(warnings).toContainEqual(replaced('workflowRunId', run.id));
    // The read that decided the write is a read warning; the write is the one replacement.
    expect(warnings.filter(entry => entry.action === 'replaced')).toHaveLength(1);
  });

  test('a claim that lands over unreadable metadata warns once as a replacement', async () => {
    const run = await hand();
    await setRunMetadata(run.id, '[1]');

    expect(await store.claimPendingWorkflowRun(run.id)).toMatchObject({ status: 'running' });

    expect(metadataWarnings()).toEqual([replaced('workflowRunId', run.id)]);
  });
});

describe('a metadata write that does not replace anything is quiet', () => {
  test('a claim the run limit refuses logs no replacement and leaves the value alone', async () => {
    await writeFile(join(root, 'config.yaml'), 'concurrency:\n  runs: 1\n');
    const holder = await hand();
    expect(await store.claimPendingWorkflowRun(holder.id)).toMatchObject({ status: 'running' });
    const refused = await hand();
    await setRunMetadata(refused.id, '[1]');
    logLines.length = 0;

    await expect(store.claimPendingWorkflowRun(refused.id)).rejects.toBeInstanceOf(RunLimitError);

    // The refusal replaces nothing and reads nothing, so the value is not reported at all.
    expect(metadataWarnings()).toEqual([]);
    expect(await storedRunMetadata(refused.id)).toBe('[1]');
  });

  test('a claim of a run that is no longer pending logs no replacement', async () => {
    const run = await hand();
    await store.updateWorkflowRun(run.id, { status: 'running' });
    await setRunMetadata(run.id, '[1]');
    logLines.length = 0;

    expect(await store.claimPendingWorkflowRun(run.id)).toBeNull();

    expect(metadataWarnings().filter(entry => entry.action === 'replaced')).toEqual([]);
  });

  test('a run update over SQL NULL is quiet, as a read of it is', async () => {
    const run = await hand();
    await setRunMetadata(run.id, null);
    logLines.length = 0;

    await store.getWorkflowRun(run.id);
    await store.updateWorkflowRun(run.id, { metadata: { a: 1 } });

    expect(metadataWarnings()).toEqual([]);
  });
});

describe('a write and a read agree on what is an object', () => {
  test('SQLite text null warns on the read and on the write, apart by action', async () => {
    const run = await hand();
    await setRunMetadata(run.id, 'null');
    logLines.length = 0;

    await store.getWorkflowRun(run.id);
    expect(metadataWarnings()).toEqual([
      expect.not.objectContaining({ action: expect.anything() }),
    ]);

    await store.updateWorkflowRun(run.id, { metadata: { a: 1 } });
    expect(metadataWarnings()).toEqual([replaced('workflowRunId', run.id)]);
  });
});
