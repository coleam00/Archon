import { afterEach, beforeEach, expect, test } from 'bun:test';
import { lstat, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getArchonConfigPath,
  getArchonWorkspacesPath,
  getFileStoreRoot,
} from '@archon/paths/archon-paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { commit } from '@archon/workflows/file-store';
import { createFileWorkflowHost } from '../../workflows/file-host';
import { readHomeReport } from './home-report';
import { openStoreForInspection } from './store-inspection';

const roots = trackTempRoots();
const prior = Object.fromEntries(
  ['ARCHON_HOME', 'DATABASE_URL'].map(key => [key, process.env[key]])
);
let home: string;

beforeEach(async () => {
  home = roots(await mkdtemp(join(tmpdir(), 'store-inspection-')));
  process.env.ARCHON_HOME = home;
  process.env.DATABASE_URL = '';
  await writeFile(getArchonConfigPath(), 'store: files\n');
});
afterEach(() => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** Every entry's own size under `path`, links not followed. */
async function lstatSum(path: string): Promise<number> {
  const info = await lstat(path);
  if (!info.isDirectory()) return info.size;
  let total = info.size;
  for (const name of await readdir(path)) total += await lstatSum(join(path, name));
  return total;
}

test("a file store is inspected with its size and every committed event row, placed by recorded root or by codebase, and a deleted run's on the store line", async () => {
  const host = await createFileWorkflowHost(getFileStoreRoot());
  const store = host.deps.store;
  const codebase = await host.records.codebases.createCodebase({
    name: 'owner/by-codebase',
    default_cwd: home,
  });
  const recordedRoot = join(getArchonWorkspacesPath(), 'owner', 'by-root');
  // Run A records its root; run B has only its codebase, so its root is the codebase's.
  const a = await store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
  await store.updateWorkflowRun(a.id, { output_root: recordedRoot });
  for (const node of ['plan', 'build', 'test'])
    await store.createWorkflowEvent({
      workflow_run_id: a.id,
      event_type: 'workflow_artifact',
      step_name: node,
    });
  const b = await store.createWorkflowRun({
    workflow_name: 'w',
    user_message: '',
    codebase_id: codebase.id,
  });
  await store.createWorkflowEvent({ workflow_run_id: b.id, event_type: 'workflow_started' });
  const eventsA = (await store.listWorkflowEvents(a.id)).length;
  const eventsB = (await store.listWorkflowEvents(b.id)).length;
  expect(eventsA).not.toBe(eventsB);
  // Run C recorded A's root but was deleted: the archive keeps its rows for the feed, and
  // with no run row they belong to no project.
  const c = await store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
  await store.updateWorkflowRun(c.id, { output_root: recordedRoot });
  await store.createWorkflowEvent({ workflow_run_id: c.id, event_type: 'workflow_started' });
  await store.cancelWorkflowRun(c.id);
  const eventsC = (await store.listWorkflowEvents(c.id)).length;
  // Only C is old: A and B have not ended, so cleanup keeps them.
  await commit(getFileStoreRoot(), [c.id], async runs => {
    const run = runs.get(c.id);
    if (!run) throw new Error('Missing run');
    run.started_at = new Date(Date.now() - 10 * 86_400_000);
    run.completed_at = run.started_at;
    return { result: undefined, changes: { runs: [{ run }] } };
  });
  expect((await store.deleteOldWorkflowRuns(7, { limit: 100 })).runs.map(run => run.id)).toEqual([
    c.id,
  ]);
  expect(eventsC).toBeGreaterThan(0);

  const inspection = await openStoreForInspection();
  if ('absent' in inspection) throw new Error('file store absent');
  const storage = await inspection.measure();
  expect(inspection.kind).toBe('files');
  expect(storage.paths).toEqual([getFileStoreRoot()]);
  expect(storage.bytes).toBe(await lstatSum(getFileStoreRoot()));
  expect(storage.bytes).toBeGreaterThan(0);
  expect(storage.events).toBe(eventsA + eventsB + eventsC);
  expect(storage.eventsByOwner).toContainEqual({
    output_root: recordedRoot,
    codebase_id: null,
    events: eventsA,
  });
  expect(storage.eventsByOwner).toContainEqual({
    output_root: null,
    codebase_id: codebase.id,
    events: eventsB,
  });
  expect(storage.eventsByOwner).toContainEqual({
    output_root: null,
    codebase_id: null,
    events: eventsC,
  });

  const report = await readHomeReport(inspection);
  const events = Object.fromEntries(report.projects.map(project => [project.key, project.events]));
  expect(events).toEqual({ 'owner/by-root': eventsA, 'owner/by-codebase': eventsB });
  expect(report.store.unattributedEvents).toBe(eventsC);
});
