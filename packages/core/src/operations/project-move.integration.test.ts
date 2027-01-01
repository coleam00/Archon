// @archon-test-isolated
/**
 * A project move and its linked worktrees: one real SQLite store and real Git repositories,
 * because what must hold is which repository Git says each worktree belongs to afterwards.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as gitModule from '@archon/git';
import { toRepoPath, toWorktreePath, verifyWorktreeOwnership } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import * as codebases from '../db/codebases';
import { closeDatabase, resetDatabase } from '../db/connection';
import { registerRepository } from '../handlers/clone';
import { setPlatformPolicies } from '../platforms/registry';
import type { Codebase } from '../schemas/codebase';
import { operatorDepsWith } from '../test/operator-deps';
import { createRegisteredWorktree } from '../workflows/registered-worktree';
import { createSqlWorkflowHost } from '../workflows/sql-host';
import { completeBranch } from './isolation-complete';
import { invokeOperation } from './operation';
import { operatorOperations } from './operator-operations';

// Creation waits up to a second before refreshing the index, which nothing here observes.
spyOn(gitModule, 'refreshWorktreeIndex').mockResolvedValue(undefined);

const inherited = {
  ARCHON_HOME: process.env.ARCHON_HOME,
  DATABASE_URL: process.env.DATABASE_URL,
};
let root: string;
let original: string;
let moved: string;
let project: Codebase;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-project-move-')));
  process.env.ARCHON_HOME = join(root, 'home');
  await mkdir(process.env.ARCHON_HOME);
  delete process.env.DATABASE_URL;
  resetDatabase();
  setPlatformPolicies([{ id: 'test', workspaceRetention: 'age-based' }]);
  original = join(root, 'demo');
  moved = join(root, 'demo2');
  await mkdir(original);
  git(original, 'init', '-qb', 'main');
  git(original, 'commit', '-q', '--allow-empty', '-m', 'init');
  const { codebaseId } = await registerRepository(codebases, original, { name: 'acme/demo' });
  const row = await codebases.getCodebase(codebaseId);
  if (!row) throw new Error('The project was not registered');
  project = row;
});

afterEach(async () => {
  await closeDatabase();
  for (const [key, value] of Object.entries(inherited)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await removeTempTree(root);
});

function git(path: string, ...args: string[]): void {
  execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
}

/** A worktree Archon created and records for the project, outside the project's folder. */
async function worktree(identifier: string): Promise<string> {
  const { env } = await createRegisteredWorktree(createSqlWorkflowHost().records.isolation, {
    request: {
      codebaseId: project.id,
      project,
      canonicalRepoPath: toRepoPath(original),
      workflowType: 'task',
      identifier,
    },
    createdByPlatform: 'test',
  });
  return env.workingPath;
}

const linkOf = (path: string) => readFile(join(path, '.git'), 'utf8');

async function move(path: string) {
  const deps = operatorDepsWith({
    projects: {
      codebases,
      isolation: createSqlWorkflowHost().records.isolation,
      renameProject: codebases.renameCodebase,
      moveProject: codebases.moveCodebase,
      deleteProject: () => Promise.reject(new Error('No project is removed here')),
    },
    userOf: async () => null,
  });
  const outcome = await invokeOperation(
    operatorOperations.projectMove,
    deps,
    { project: project.id, path },
    { kind: 'operator' },
    'cli'
  );
  if (!outcome.ok) throw new Error(JSON.stringify(outcome));
  return outcome.result;
}

test.each([
  ['a move after the folder was renamed', true],
  ['a repeated move of a project an older version already moved', false],
])('%s reconnects its worktrees and keeps the work in them', async (_, registrationMoves) => {
  const path = await worktree('b1');
  await writeFile(join(path, 'draft.txt'), 'unfinished');
  await rename(original, moved);
  if (!registrationMoves) await codebases.moveCodebase(project.id, moved);

  const result = await move(moved);

  expect(result).toMatchObject({ moved: registrationMoves, reconnectedWorktrees: [path] });
  expect(result.unlinkedWorktrees).toBeUndefined();
  await verifyWorktreeOwnership(toWorktreePath(path), toRepoPath(moved));
  expect(await readFile(join(path, 'draft.txt'), 'utf8')).toBe('unfinished');
});

test('a move to a copy takes no worktree that works with the original, also when it reconnects another', async () => {
  const live = await worktree('live');
  const broken = await worktree('broken');
  await cp(original, moved, { recursive: true });
  const brokenLink = await linkOf(broken);
  await writeFile(join(broken, '.git'), brokenLink.replace('/demo/', '/gone/'));
  const before = await linkOf(live);

  const result = await move(moved);

  expect(result.reconnectedWorktrees).toEqual([broken]);
  expect(result.unlinkedWorktrees).toEqual([{ path: live, reason: expect.any(String) }]);
  expect(await linkOf(live)).toBe(before);
  await verifyWorktreeOwnership(toWorktreePath(live), toRepoPath(original));
  await verifyWorktreeOwnership(toWorktreePath(broken), toRepoPath(moved));
});

test('a move to a fresh clone reports a worktree the clone has no record of and leaves its link', async () => {
  const path = await worktree('b1');
  const before = await linkOf(path);
  git(root, 'clone', '-q', original, moved);
  await rename(original, join(root, 'elsewhere'));

  const result = await move(moved);

  expect(result.reconnectedWorktrees).toBeUndefined();
  expect(result.unlinkedWorktrees).toEqual([{ path, reason: expect.any(String) }]);
  expect(await linkOf(path)).toBe(before);
});

test('a worktree whose own folder moved too is reported, and reconnected once it is back', async () => {
  const path = await worktree('b1');
  const away = join(root, 'away');
  await rename(original, moved);
  await rename(path, away);

  const result = await move(moved);

  expect(result.reconnectedWorktrees).toBeUndefined();
  expect(result.unlinkedWorktrees).toEqual([{ path, reason: expect.any(String) }]);
  await rename(away, path);
  expect((await move(moved)).reconnectedWorktrees).toEqual([path]);
});

test('completing a branch whose worktree lost its repository names the move, forced or not', async () => {
  const path = await worktree('b1');
  await rename(original, moved);
  await codebases.moveCodebase(project.id, moved);
  const [env] = await createSqlWorkflowHost().records.isolation.listByCodebase(project.id);
  if (!env?.branch_name) throw new Error('The worktree has no branch');

  const blocked = await completeBranch({ branch: env.branch_name });
  const forced = await completeBranch({ branch: env.branch_name, force: true });

  const fix = expect.stringContaining('archon project move');
  expect(blocked).toMatchObject({
    refusal: {
      code: 'completion_blocked',
      blockers: [
        { reason: 'uncommitted_unverified', message: fix },
        { reason: 'commits_unverified', message: fix },
      ],
    },
  });
  expect(forced).toMatchObject({ refusal: { code: 'not_removable', message: fix } });
  expect(await linkOf(path)).toContain('gitdir:');
});

test('completing a branch that is gone with its worktree reports only what Git said', async () => {
  const path = await worktree('b1');
  const [env] = await createSqlWorkflowHost().records.isolation.listByCodebase(project.id);
  if (!env?.branch_name) throw new Error('The worktree has no branch');
  git(original, 'worktree', 'remove', '--force', path);
  git(original, 'branch', '-qD', env.branch_name);

  const blocked = await completeBranch({ branch: env.branch_name });

  if (blocked.ok) throw new Error('The branch was completed');
  expect(blocked.refusal).toMatchObject({
    code: 'completion_blocked',
    blockers: [
      { reason: 'commits_unverified', message: expect.stringContaining('unknown revision') },
    ],
  });
  expect(blocked.refusal.message).not.toContain('git worktree repair');
});
