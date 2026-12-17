// @archon-test-isolated
/**
 * The landing branch a bound start takes when it runs: the one its preparation recorded
 * while the item still records it, else the item's branch read again as the run's own
 * user. Real SQLite and real git, with a remote that answers only a GitHub token.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectKeyForCodebase } from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { OPERATOR_START_BINDING_ID } from '@archon/workflows/schemas/resource-start';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { createCodebase } from '../db/codebases';
import { closeDatabase, resetDatabase } from '../db/connection';
import { saveUserGithubToken } from '../db/user-github-token-store';
import { findOrCreateUserByPlatformIdentity } from '../db/users';
import type { Codebase } from '../schemas/codebase';
import { LandingBranchRefusedError } from './item-landing';
import { landingLane } from './resource-start-landing';
import { createSqlWorkflowHost } from './sql-host';

// Per-user GitHub mode. The host's own token can read the remote, so a read made with it
// instead of the run user's credential succeeds where it must be refused.
const env = {
  GITHUB_APP_ID: '1',
  TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32),
  GH_TOKEN: 'host-token',
  ARCHON_HOME: '',
  DATABASE_URL: '',
};
const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
let root: string;
let codebase: Codebase;

function git(cwd: string, args: string[]): void {
  const done = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    env: process.env,
  });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-start-landing-')));
  Object.assign(process.env, env, { ARCHON_HOME: join(root, 'home') });
  Reflect.deleteProperty(process.env, 'DATABASE_URL');
  await mkdir(join(root, 'home'), { recursive: true });
  resetDatabase();
  // A remote with `main`, `feat/order` and `feat/other`, reachable only with a token.
  const remote = join(root, 'remote.git');
  const project = join(root, 'project');
  git(root, ['init', '-q', '--bare', '--initial-branch=main', remote]);
  await mkdir(project);
  git(project, ['init', '-q', '--initial-branch=main']);
  git(project, ['commit', '-q', '--allow-empty', '-m', 'base']);
  git(project, ['config', 'protocol.ext.allow', 'always']);
  git(project, [
    'remote',
    'add',
    'origin',
    `ext::sh -c test% -n% "$GH_TOKEN"% &&% exec% %S% '${remote}'`,
  ]);
  for (const branch of ['main', 'feat/order', 'feat/other'])
    git(project, ['push', '-q', 'origin', `main:refs/heads/${branch}`]);
  codebase = await createCodebase({
    name: 'project',
    default_cwd: project,
    default_branch: 'main',
  });
  await writeFile(join(root, 'home', 'config.yaml'), 'defaultAssistant: claude\n');
});

afterEach(async () => {
  await closeDatabase();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  await removeTempTree(root);
});

async function itemLandingOn(branch: string): Promise<WorkflowItem> {
  const { store } = createSqlWorkflowHost().deps;
  const projectKey = projectKeyForCodebase(codebase, codebase.default_cwd);
  await store.recordItemLanding({ projectKey, key: 'WO-1', branch, fromRun: null });
  const found = await store.getItemRuns(projectKey, 'WO-1');
  if (!found) throw new Error('item was not recorded');
  return found.item;
}

async function user(name: string, token?: string): Promise<string> {
  const { id } = await findOrCreateUserByPlatformIdentity('cli', name);
  if (token)
    await saveUserGithubToken({
      userId: id,
      githubUserId: 7,
      githubLogin: name,
      accessToken: token,
    });
  return id;
}

const worktree = (landing?: string) =>
  ({ kind: 'worktree', ...(landing ? { landing } : {}) }) as const;

/** A run's `resource_start` origin, as preparation writes it for a start by `bindingId`. */
const startedBy = (bindingId: string) => ({
  resource_start: { receiptId: crypto.randomUUID(), bindingId },
});

test('with no recorded landing the remote is read as the run user: a connected one reads it', async () => {
  const item = await itemLandingOn('feat/order');
  const host = createSqlWorkflowHost();

  const connected = await user('connected', 'user-token');
  expect(
    await landingLane(
      host,
      codebase,
      { item_id: item.id, user_id: connected, metadata: {} },
      worktree()
    )
  ).toMatchObject({ baseOverride: 'feat/order' });

  const unconnected = await user('unconnected');
  await expect(
    landingLane(
      host,
      codebase,
      { item_id: item.id, user_id: unconnected, metadata: {} },
      worktree()
    )
  ).rejects.toBeInstanceOf(LandingBranchRefusedError);
});

test('a recorded landing the item still records is taken without reading the remote', async () => {
  const item = await itemLandingOn('feat/order');
  const unconnected = await user('unconnected');

  expect(
    await landingLane(
      createSqlWorkflowHost(),
      codebase,
      { item_id: item.id, user_id: unconnected, metadata: {} },
      worktree('feat/order')
    )
  ).toMatchObject({ baseOverride: 'feat/order' });
});

test('a recorded landing the item no longer records is read again as the run user', async () => {
  await itemLandingOn('feat/order');
  const item = await itemLandingOn('feat/other');
  const connected = await user('connected', 'user-token');

  expect(
    await landingLane(
      createSqlWorkflowHost(),
      codebase,
      { item_id: item.id, user_id: connected, metadata: {} },
      worktree('feat/order')
    )
  ).toMatchObject({ baseOverride: 'feat/other' });

  const unconnected = await user('unconnected');
  await expect(
    landingLane(
      createSqlWorkflowHost(),
      codebase,
      { item_id: item.id, user_id: unconnected, metadata: {} },
      worktree('feat/order')
    )
  ).rejects.toBeInstanceOf(LandingBranchRefusedError);
});

test("an operator's explicit base outranks the landing branch; a binding's static base does not", async () => {
  const item = await itemLandingOn('feat/order');
  // Unconnected: a landing read would be refused, so a base taken without one proves no read.
  const unconnected = await user('unconnected');
  const lane = { kind: 'worktree', baseOverride: 'feat/other', landing: 'feat/order' } as const;
  const run = (bindingId: string) => ({
    item_id: item.id,
    user_id: unconnected,
    metadata: startedBy(bindingId),
  });

  expect(
    await landingLane(createSqlWorkflowHost(), codebase, run(OPERATOR_START_BINDING_ID), lane)
  ).toMatchObject({ baseOverride: 'feat/other' });
  expect(
    await landingLane(createSqlWorkflowHost(), codebase, run('binding-1'), lane)
  ).toMatchObject({ baseOverride: 'feat/order' });
});
