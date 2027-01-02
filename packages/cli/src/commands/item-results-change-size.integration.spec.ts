// @archon-test-isolated
/**
 * Each run that ended at a commit records the size of its change over its landing branch,
 * from their merge base, so a merge of the landing branch adds nothing; the item read shows
 * it without running a diff.
 * Real SQLite, every command in this process through its CLI route.
 */
import { expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { route } from '../test-support/cli-route';
import {
  detail,
  itemRuns,
  makeFixture,
  PROJECT,
  REVIEW,
  run,
} from '../test-support/item-results-fixture';

const track = trackTempRoots();

// Adds `lines` lines to `file` and commits them, removing `drop` when it is set, then fails
// when `fail` is set. It declares no `returns:`: a run that only commits still has a size.
const BUILD = `name: build
description: Add lines to the change.
inputs:
  file: { required: true }
  lines: { required: true }
  drop: { default: '' }
  fail: { default: '' }
nodes:
  - id: write
    bash: |
      seq "$INPUTS_LINES" >> "$INPUTS_FILE"
      if [ -n "$INPUTS_DROP" ]; then git rm -q "$INPUTS_DROP"; fi
      git add -A
      git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m build
  - id: after
    depends_on: [write]
    bash: |
      if [ -n "$INPUTS_FAIL" ]; then exit 1; fi
`;

// Merges the landing branch into the change to keep it up to date.
const MERGE = `name: merge
description: Merge release into the change.
nodes:
  - id: merge
    bash: |
      git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false -c core.hooksPath=/dev/null merge -q --no-edit release
`;

// Returns each earlier run's size as \`item()\` reads it.
const SIZES = `name: sizes
description: Read the item's change sizes.
mutates_checkout: false
returns: read
nodes:
  - id: read
    runtime: bun
    script: |
      import { emit, item } from 'archon:script';
      emit({ sizes: (item()?.runs ?? []).map(run => run.changeSize) });
    output_format: { type: object, properties: { sizes: { type: array } }, required: [sizes] }
`;

test('each run that ended at a commit shows the size of its own change over the landing branch', async () => {
  const fixture = await makeFixture(track, 'change-size', {
    build: BUILD,
    merge: MERGE,
    review: REVIEW,
    sizes: SIZES,
  });
  const git = (...args: string[]): string => {
    const result = Bun.spawnSync(
      ['git', '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
      { cwd: fixture.projectRoot }
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const root = fixture.projectRoot;
  writeFileSync(join(root, '.archon', 'config.yaml'), 'worktree:\n  baseBranch: release\n');
  writeFileSync(join(root, 'base.txt'), 'base\n');
  // A landing branch that is not the default proves the run's resolved branch is the one measured.
  git('symbolic-ref', 'HEAD', 'refs/heads/release');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const cutFrom = git('rev-parse', 'HEAD');
  const inWorktree = (workflow: string, inputs: string[], flags: string[] = []) =>
    fixture.attemptStart([
      ...run(workflow, ...inputs).filter(arg => arg !== '--no-worktree'),
      ...flags,
    ]);

  // Each start cuts its own worktree from release.
  expect((await inWorktree('build', ['file=a.txt', 'lines=40', 'drop=base.txt'])).exitCode).toBe(0);
  // A build that commits and then fails still ended at its commit.
  expect((await inWorktree('build', ['file=b.txt', 'lines=7', 'fail=yes'])).exitCode).not.toBe(0);
  expect((await inWorktree('sizes', [])).exitCode).toBe(0);
  // A run that adopts the first build's estate changes nothing and keeps its size.
  const [first] = await itemRuns(fixture);
  expect((await inWorktree('review', [], ['--adopt', String(first?.id)])).exitCode).toBe(0);
  // The landing branch moves on and the change merges it in: the merge adds nothing.
  writeFileSync(join(root, 'landed.txt'), `${'landed\n'.repeat(500)}`);
  git('add', '-A');
  git('commit', '-q', '-m', 'landed');
  const landed = git('rev-parse', 'HEAD');
  expect((await inWorktree('merge', [], ['--adopt', String(first?.id)])).exitCode).toBe(0);
  // A run in place on release measures against release itself: nothing of its own.
  await fixture.start(run('review'));

  const runs = await itemRuns(fixture);
  const built = { base: cutFrom, files: 2, added: 40, removed: 1 };
  const failed = { base: cutFrom, files: 1, added: 7, removed: 0 };
  expect(runs.map(read => [read.workflow, read.status, read.changeSize])).toEqual([
    ['build', 'completed', { ...built, commit: expect.any(String) }],
    ['build', 'failed', { ...failed, commit: expect.any(String) }],
    ['sizes', 'completed', { base: cutFrom, commit: cutFrom, files: 0, added: 0, removed: 0 }],
    ['review', 'completed', runs[0]?.changeSize],
    ['merge', 'completed', { ...built, base: landed, commit: expect.any(String) }],
    ['review', 'completed', { base: landed, commit: landed, files: 0, added: 0, removed: 0 }],
  ]);
  // A script's item() read carries the sizes the earlier runs recorded.
  expect((await detail(fixture, runs[2]?.id)).result.value).toEqual({
    sizes: [runs[0]?.changeSize, runs[1]?.changeSize, null],
  });

  // The read takes the recorded sizes and runs no diff.
  const trace = join(root, '..', 'git-trace');
  const read = await fixture.attempt(
    route.item,
    ['item', 'get', '--project', PROJECT, '--item', 'issue-1'],
    {
      GIT_TRACE: trace,
    }
  );
  expect(read.exitCode).toBe(0);
  expect(existsSync(trace) ? readFileSync(trace, 'utf8') : '').not.toContain('git diff');
  const lines = read.stdout.split('\n');
  // The first `change:` line after the run's own line is its size.
  const sizeLine = (id: string | undefined) =>
    lines
      .slice(lines.findIndex(line => line.includes(String(id).slice(0, 8))))
      .find(line => line.trim().startsWith('change:')) ?? '';
  expect(sizeLine(runs[0]?.id)).toContain('2 files, +40 -1');
  expect(sizeLine(runs[1]?.id)).toContain('+7 -0');
  expect(sizeLine(runs[4]?.id)).toContain('2 files, +40 -1');
});
