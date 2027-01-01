import { expect, test } from 'bun:test';
import type { RemoveOrphanFilesResult } from '@archon/core/operations/run-cleanup-operations';
import type { RetentionReport } from '@archon/core/services/cleanup/reports';
import { RUN_CLEANUP_OPERATION_TEXT, formatBytes } from './run-cleanup-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const store = operationTextStore();
const NOTHING_REMOVED = 'Nothing was removed. Run again with --yes to remove them.';
const files = { removedBytes: 4096, removedSourceEntries: 1, failed: [], unlocated: ['r2'] };
const { runDeleteOld, runRemoveOrphanFiles, runRetireFiles } = RUN_CLEANUP_OPERATION_TEXT;

test('a listing of old runs names each and says nothing was removed; a delete says what went', async () => {
  const runs = [{ id: 'r1', codebaseId: null }];
  const listed = await runDeleteOld.text(
    { days: 7, applied: false, runs, events: { removed: 14 }, stateRevisions: 2 },
    store
  );
  expect(listed.split('\n')).toEqual([
    '  r1',
    'Would delete 1 workflow run(s) older than 7 days, with their files.',
    'Would remove 14 event row(s) of deleted runs (including archived copies).',
    'Would prune 2 state revision(s) older than 7 days.',
    NOTHING_REMOVED,
  ]);

  const deleted = await runDeleteOld.text(
    { days: 7, applied: true, runs, events: { removed: 14 }, files, stateRevisions: 2 },
    store
  );
  expect(deleted).toContain(
    'Deleted 1 workflow run(s) older than 7 days and removed 4.0 KB of their files and 1 shared workflow source entry.'
  );
  expect(deleted).toContain('Removed 14 event row(s) of deleted runs (including archived copies).');
  expect(deleted).toContain('1 deleted run(s) had no storage location');
  expect(deleted).toContain('Pruned 2 state revision(s) older than 7 days.');
  expect(deleted).not.toContain(NOTHING_REMOVED);

  const orphansOnly = await runDeleteOld.text(
    { days: 7, applied: false, runs: [], events: { removed: 9 }, stateRevisions: 0 },
    store
  );
  expect(orphansOnly.split('\n')).toEqual([
    'No workflow runs older than 7 days to clean up.',
    'Would remove 9 event row(s) of deleted runs (including archived copies).',
    'Would prune 0 state revision(s) older than 7 days.',
    NOTHING_REMOVED,
  ]);
});

test('a delete that left paths prints what went, each path and the refusal', () => {
  const text = runDeleteOld.refusal?.({
    code: 'removal_incomplete',
    message: 'Deleted 1 run(s) older than 7 days, but 1 path(s) could not be removed.',
    result: {
      days: 7,
      runs: [{ id: 'r1', codebaseId: null }],
      events: { removed: 0 },
      files: { ...files, unlocated: [], failed: [{ path: '/p', error: 'EACCES' }] },
      stateRevisions: 0,
    },
  });
  expect(text?.split('\n')).toEqual([
    'Deleted 1 workflow run(s) older than 7 days and removed 4.0 KB of their files and 1 shared workflow source entry.',
    'Could not remove 1 path(s):',
    '  /p: EACCES',
    'Error: Deleted 1 run(s) older than 7 days, but 1 path(s) could not be removed.',
  ]);
});

const scan: RemoveOrphanFilesResult['scan'] = {
  orphans: [
    {
      path: '/w/o/r/artifacts/runs/a',
      bytes: 2048,
      project: '/w/o/r',
      file: 'artifacts',
      kind: 'run',
    },
  ],
  linked: [{ path: '/w/o/r/logs', linksTo: '/elsewhere' }],
  deferred: { paths: [], readyAt: null },
  failed: [],
};

test('an orphan listing names each path, the store it could not check, and exits 0', async () => {
  const result = { applied: false as const, openedStore: 'sqlite' as const, scan };
  const text = await runRemoveOrphanFiles.text(result, store);
  expect(text).toContain('Skipped /w/o/r/logs: it links to /elsewhere');
  expect(text).toContain(`${formatBytes(2048)}\t/w/o/r/artifacts/runs/a`);
  expect(text).toContain('This command opened the SQLite database and cannot check a PostgreSQL');
  expect(text.endsWith(NOTHING_REMOVED)).toBe(true);
  expect(runRemoveOrphanFiles.exitCode?.(result)).toBe(0);
});

test('an orphan scan that could not check a path exits 1; a PostgreSQL store adds no note', async () => {
  const result = {
    applied: false as const,
    openedStore: 'postgresql' as const,
    scan: {
      orphans: [],
      linked: [],
      deferred: { paths: [], readyAt: null },
      failed: [{ path: '/x', file: 'logs' as const, error: 'ELOOP' }],
    },
  };
  const text = await runRemoveOrphanFiles.text(result, store);
  expect(text).toContain('Could not check 1 path(s); nothing is listed or removed for them:');
  expect(text).not.toContain('No files of deleted runs found.');
  expect(text).not.toContain('PostgreSQL');
  expect(runRemoveOrphanFiles.exitCode?.(result)).toBe(1);
});

const report = (applied: boolean): RetentionReport => ({
  days: 14,
  applied,
  projects: [
    {
      root: '/w/o/r',
      runs: 1,
      bytes: 2000,
      byKind: { artifacts: 2000, logs: 0, source: 0 },
      runPaths: [],
      sourceEntries: [],
    },
  ],
  kept: [{ runId: 'r2', reason: 'live_sub_run' }],
  failed: [],
  unlocated: [],
  events: { removed: 42 },
});

test('a retention listing prints each project, the events and what it keeps', async () => {
  const text = await runRetireFiles.text(report(false), store);
  expect(text.split('\n')).toEqual([
    `/w/o/r: 1 run(s), ${formatBytes(2000)}`,
    `Would free ${formatBytes(2000)} from runs that ended more than 14 days ago; 1 run(s) would have all their files removed. Their rows stay.`,
    'Would remove 42 streamed provider event row(s) of runs that ended more than 14 days ago; their other events stay.',
    'Kept r2: a sub-run of it has not ended.',
    NOTHING_REMOVED,
  ]);
  const applied = await runRetireFiles.text(report(true), store);
  expect(applied).toStartWith(`/w/o/r: 1 run(s), ${formatBytes(2000)}\nFreed `);
  expect(applied).toContain('Removed 42 streamed provider event row(s)');
  expect(applied).not.toContain(NOTHING_REMOVED);
});
