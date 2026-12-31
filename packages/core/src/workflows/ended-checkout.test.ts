import { describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { IsolationEnvironmentRow } from '@archon/isolation/types';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { createEndedCheckout, createEndedOffBranch } from './ended-checkout';

const track = trackTempRoots();

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

/** A repository with one commit and a worktree on branch `lane`. */
function fixture(): { worktree: string } {
  const root = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-ended-checkout-'))));
  const repo = join(root, 'repo');
  const worktree = join(root, 'lane');
  Bun.spawnSync(['git', 'init', '-q', '--initial-branch=main', repo]);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'a.txt'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'a');
  git(repo, 'worktree', 'add', '-qb', 'lane', worktree);
  return { worktree };
}

function run(fields: Partial<WorkflowRun>): WorkflowRun {
  return {
    id: 'ended-run',
    codebase_id: 'codebase',
    working_path: null,
    metadata: {},
    ...fields,
  } as WorkflowRun;
}

function env(fields: Partial<IsolationEnvironmentRow>): IsolationEnvironmentRow {
  return {
    provider: 'worktree',
    status: 'active',
    branch_name: 'lane',
    ...fields,
  } as IsolationEnvironmentRow;
}

const resolver = (found: IsolationEnvironmentRow | null) =>
  createEndedCheckout({ findEnvironmentByPath: async () => found });

describe('the checkout an ended run left', () => {
  test('is its worktree branch at the commit it ended on', async () => {
    const { worktree } = fixture();
    const ended = await resolver(env({ working_path: worktree }))(run({ working_path: worktree }));
    expect(ended).toEqual({
      handoff: { runId: 'ended-run', branch: 'lane', commit: git(worktree, 'rev-parse', 'HEAD') },
    });
  });

  test('a run that worked on a copy hands on the checkout it was given', async () => {
    const given = { runId: 'build', branch: 'lane', commit: 'b'.repeat(40) };
    const ended = await resolver(null)(
      run({ metadata: { checkout_handoff: { ...given, lane: 'copy' } } })
    );
    expect(ended).toEqual({ handoff: given });
  });

  // The refusal names the run, so the receipt says whose checkout is missing.
  test.each([
    ['a run in place', null],
    ['a removed worktree', env({ status: 'destroyed' })],
  ])('%s left no branch', async (_label, found) => {
    const { worktree } = fixture();
    const ended = await resolver(found)(run({ working_path: worktree }));
    expect(ended).toMatchObject({ refused: expect.stringContaining('ended-run') });
  });

  test('a worktree that left its branch is refused, naming the run', async () => {
    const { worktree } = fixture();
    git(worktree, 'switch', '-q', '--detach');
    const ended = await resolver(env({ working_path: worktree }))(run({ working_path: worktree }));
    expect(ended).toMatchObject({ refused: expect.stringContaining('ended-run') });
  });

  test('a worktree whose branch has no commit is refused, naming the run', async () => {
    const { worktree } = fixture();
    git(worktree, 'update-ref', '-d', 'refs/heads/lane');
    const ended = await resolver(env({ working_path: worktree }))(run({ working_path: worktree }));
    expect(ended).toEqual({ refused: expect.stringContaining('ended-run') });
  });
});

const offBranch = (found: IsolationEnvironmentRow | null) =>
  createEndedOffBranch({ findEnvironmentByPath: async () => found });

describe('whether a completing run left its worktree off its branch', () => {
  test('a worktree on its branch is not', async () => {
    const { worktree } = fixture();
    const ended = run({ working_path: worktree });
    expect(await offBranch(env({ working_path: worktree }))(ended)).toBeUndefined();
  });

  test('a worktree on another branch names both', async () => {
    const { worktree } = fixture();
    git(worktree, 'checkout', '-qb', 'work');
    const ended = run({ working_path: worktree });
    expect(await offBranch(env({ working_path: worktree }))(ended)).toEqual({
      path: worktree,
      branch: 'lane',
      current: 'work',
    });
  });

  test('a detached worktree is on no branch', async () => {
    const { worktree } = fixture();
    git(worktree, 'switch', '-q', '--detach');
    const ended = run({ working_path: worktree });
    expect(await offBranch(env({ working_path: worktree }))(ended)).toMatchObject({
      current: null,
    });
  });

  // Each of these is off `lane` on disk, so only the skip keeps it from being reported.
  test.each([
    [
      'a run on a copy',
      {
        checkout_handoff: { runId: 'build', branch: 'lane', commit: 'b'.repeat(40), lane: 'copy' },
      },
      env({}),
    ],
    [
      'a run on a pull request head',
      {
        pr_head: {
          pr: { repo: { host: 'github.com', path: 'o/r' }, number: 1 },
          commit: 'c'.repeat(40),
          ref: 'refs/pull/1/head',
        },
      },
      env({}),
    ],
    ['a run in place', {}, null],
    ['a run whose worktree was removed', {}, env({ status: 'destroyed' })],
  ])('%s holds no branch', async (_label, metadata, found) => {
    const { worktree } = fixture();
    git(worktree, 'switch', '-q', '--detach');
    const ended = run({ working_path: worktree, metadata });
    expect(await offBranch(found)(ended)).toBeUndefined();
  });

  test('a worktree whose HEAD cannot be read throws', async () => {
    const { worktree } = fixture();
    writeFileSync(join(worktree, '.git'), 'gitdir: /nowhere\n');
    const ended = run({ working_path: worktree });
    await expect(offBranch(env({ working_path: worktree }))(ended)).rejects.toThrow();
  });
});
