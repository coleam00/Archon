import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getArchonConfigPath, getFileStoreRoot } from '@archon/paths/archon-paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createFileWorkflowStore } from '@archon/workflows/file-store';
import { openStoreForInspection } from './store-inspection';

const roots = trackTempRoots();
const prior = { home: process.env.ARCHON_HOME, url: process.env.DATABASE_URL };

beforeEach(async () => {
  process.env.ARCHON_HOME = roots(await mkdtemp(join(tmpdir(), 'store-inspection-')));
  process.env.DATABASE_URL = '';
  await writeFile(getArchonConfigPath(), 'store: files\n');
});
afterEach(() => {
  for (const [key, value] of [
    ['ARCHON_HOME', prior.home],
    ['DATABASE_URL', prior.url],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('a file store is inspected with every committed event row, by the run it belongs to', async () => {
  const store = await createFileWorkflowStore({ root: getFileStoreRoot() });
  const run = await store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
  await store.createWorkflowEvent({ workflow_run_id: run.id, event_type: 'workflow_started' });
  await store.createWorkflowEvent({
    workflow_run_id: run.id,
    event_type: 'workflow_artifact',
    step_name: 'a',
  });
  const committed = (await store.listWorkflowEvents(run.id)).length;
  expect(committed).toBeGreaterThanOrEqual(2);

  const inspection = await openStoreForInspection();
  if ('absent' in inspection) throw new Error('file store absent');
  const storage = await inspection.measure();
  expect(inspection.kind).toBe('files');
  expect(storage.events).toBe(committed);
  expect(storage.eventsByOwner).toEqual([
    { output_root: null, codebase_id: null, events: committed },
  ]);
  expect(storage.paths).toEqual([getFileStoreRoot()]);
});
