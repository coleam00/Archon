/**
 * The file-store snapshot reads committed logs only: it creates nothing, writes nothing,
 * takes no lock, and answers retention as the store does.
 */
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { lstat, mkdtemp, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { trackTempRoots } from '@archon/paths/test-utils';
import { commit } from './commit';
import { readFileStoreSnapshot } from './snapshot';
import { createFileWorkflowStore } from './store';

const roots = trackTempRoots();
const noCodebase = async (): Promise<null> => null;

async function tree(dir: string): Promise<string[]> {
  const info = await lstat(dir);
  const lines = [`${dir} ${String(info.size)} ${String(info.mtimeMs)}`];
  if (info.isDirectory())
    for (const name of (await readdir(dir)).sort()) lines.push(...(await tree(join(dir, name))));
  return lines;
}

test('a root with no file store is absent and stays uncreated', async () => {
  const root = join(roots(await mkdtemp(join(tmpdir(), 'file-snapshot-'))), 'store');
  expect(await readFileStoreSnapshot(root, noCodebase)).toBe('absent');
  expect(existsSync(root)).toBe(false);
});

test('reads runs, event rows and retention as the store does, under a held lock, writing nothing', async () => {
  const root = roots(await mkdtemp(join(tmpdir(), 'file-snapshot-')));
  const store = await createFileWorkflowStore({ root });
  const ended = await store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
  await store.createWorkflowEvent({ workflow_run_id: ended.id, event_type: 'workflow_started' });
  await store.createWorkflowEvent({
    workflow_run_id: ended.id,
    event_type: 'workflow_artifact',
    step_name: 'a',
  });
  await store.cancelWorkflowRun(ended.id);
  const live = await store.createWorkflowRun({ workflow_name: 'w', user_message: '' });

  // Holding the commit lock: a snapshot that took it would wait here. The trees are read
  // inside the lock, whose own file changes the root.
  const { snapshot, before, after } = await commit(root, [], async () => {
    const before = await tree(root);
    const snapshot = await readFileStoreSnapshot(root, noCodebase);
    return { result: { snapshot, before, after: await tree(root) }, changes: {} };
  });
  if (snapshot === 'absent') throw new Error('store missing');
  expect(after).toEqual(before);

  expect([...snapshot.runs.keys()].sort()).toEqual([ended.id, live.id].sort());
  for (const run of [ended, live])
    expect(snapshot.events.get(run.id)).toBe((await store.listWorkflowEvents(run.id)).length);
  expect(snapshot.events.get(ended.id)).toBeGreaterThanOrEqual(2);
  expect(await snapshot.listRunFilesRetention(0)).toEqual(await store.listRunFilesRetention(0));
});
