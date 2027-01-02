// @archon-test-isolated
/**
 * The landing branch a bound start takes when it runs: the one its preparation recorded
 * while the item still records it, else the item's branch read again as the run's own
 * user; and the worktree then cut, as that user too. Real SQLite and real git, with a remote that
 * answers only a GitHub token.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toBranchName } from '@archon/git';
import { projectKeyForCodebase } from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  disposeWorkflowSource,
  preparedWorkflowSourceRecord,
  prepareWorkflowSource,
} from '@archon/workflows/run-source';
import { OPERATOR_START_BINDING_ID } from '@archon/workflows/schemas/resource-start';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { createCodebase } from '../db/codebases';
import { closeDatabase, resetDatabase } from '../db/connection';
import { saveUserGithubToken } from '../db/user-github-token-store';
import { findOrCreateUserByPlatformIdentity } from '../db/users';
import type { IGitHubAppAuthProvider } from '../github-auth/types';
import type { Codebase } from '../schemas/codebase';
import { definitionsStartCommit } from './binding-definitions';
import { LandingBranchRefusedError } from './item-landing';
import { landingLane } from './resource-start-landing';
import { executionLane } from './resource-start-lanes';
import { createSqlWorkflowHost } from './sql-host';
import { registerGitHubAppAuthProvider } from '../github-auth/process-app';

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

function git(cwd: string, args: string[]): string {
  const done = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    env: process.env,
  });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  return done.stdout.toString().trim();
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

async function itemLandingOn(branch: string, on = codebase): Promise<WorkflowItem> {
  const { store } = createSqlWorkflowHost().deps;
  const projectKey = projectKeyForCodebase(on, on.default_cwd);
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

/** A landing branch an unconnected user could not read: refused with the connect step. */
const connectRefusal = {
  name: LandingBranchRefusedError.name,
  message: expect.stringMatching(/could not be read: .*`archon auth github`.*Web UI Settings page/),
};

const worktree = (landing?: string) =>
  ({ kind: 'worktree', ...(landing ? { landing } : {}) }) as const;

/** A workflow that declares nothing about its checkout, so it may mutate it. */
const mutating = {};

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
      worktree(),
      mutating
    )
  ).toMatchObject({ baseOverride: 'feat/order' });

  const unconnected = await user('unconnected');
  await expect(
    landingLane(
      host,
      codebase,
      { item_id: item.id, user_id: unconnected, metadata: {} },
      worktree(),
      mutating
    )
  ).rejects.toMatchObject(connectRefusal);
});

test('a recorded landing the item still records is taken without reading the remote', async () => {
  const item = await itemLandingOn('feat/order');
  const unconnected = await user('unconnected');

  expect(
    await landingLane(
      createSqlWorkflowHost(),
      codebase,
      { item_id: item.id, user_id: unconnected, metadata: {} },
      worktree('feat/order'),
      mutating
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
      worktree('feat/order'),
      mutating
    )
  ).toMatchObject({ baseOverride: 'feat/other' });

  const unconnected = await user('unconnected');
  await expect(
    landingLane(
      createSqlWorkflowHost(),
      codebase,
      { item_id: item.id, user_id: unconnected, metadata: {} },
      worktree('feat/order'),
      mutating
    )
  ).rejects.toMatchObject(connectRefusal);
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

  // One path carries the base to isolation: the lane's own, or `landing`, never both.
  expect(
    await landingLane(
      createSqlWorkflowHost(),
      codebase,
      run(OPERATOR_START_BINDING_ID),
      lane,
      mutating
    )
  ).toEqual({
    lane,
    baseOverride: 'feat/other',
    landing: undefined,
    remoteIdentity: expect.any(Function),
  });
  expect(
    await landingLane(createSqlWorkflowHost(), codebase, run('binding-1'), lane, mutating)
  ).toEqual({
    lane: { kind: 'worktree', landing: 'feat/order' },
    baseOverride: 'feat/order',
    landing: toBranchName('feat/order'),
    remoteIdentity: expect.any(Function),
  });
});

// `main` is the default branch: an item can land on it too.
test.each(['feat/order', 'main'])(
  'a read-only in-place start on an item that lands on %s takes it as its base and cuts nothing',
  async branch => {
    const item = await itemLandingOn(branch);
    const connected = await user('connected', 'user-token');
    const lane = { kind: 'in-place' } as const;

    expect(
      await landingLane(
        createSqlWorkflowHost(),
        codebase,
        { item_id: item.id, user_id: connected, metadata: {} },
        lane,
        { mutates_checkout: false }
      )
    ).toEqual({
      lane,
      baseOverride: branch,
      landing: undefined,
      remoteIdentity: expect.any(Function),
    });
  }
);

describe('the worktree cut for a start', () => {
  let remote: string;
  let clone: string;
  let managed: Codebase;
  let landingCommit: string;

  // An Archon-managed clone on `main`, made before the landing branch got its commit.
  beforeEach(async () => {
    remote = join(root, 'remote.git');
    clone = join(root, 'home', 'workspaces', 'acme', 'widgets', 'source');
    await mkdir(join(clone, '..'), { recursive: true });
    git(root, ['clone', '-q', remote, clone]);
    const project = codebase.default_cwd;
    git(project, ['commit', '-q', '--allow-empty', '-m', 'on the landing branch']);
    landingCommit = git(project, ['rev-parse', 'HEAD']);
    git(project, ['push', '-q', 'origin', 'HEAD:refs/heads/feat/order']);
    managed = await createCodebase({
      name: 'acme/widgets',
      default_cwd: clone,
      default_branch: 'main',
    });
  });

  /** The remote answers the run user's token and refuses the host's, which this process holds. */
  function answerOnlyTheRunUser(): void {
    git(clone, ['config', 'protocol.ext.allow', 'always']);
    git(clone, [
      'remote',
      'set-url',
      'origin',
      `ext::sh -c test% "$GH_TOKEN"% =% user-token% &&% exec% %S% '${remote}'`,
    ]);
    expect(() => git(clone, ['ls-remote', 'origin'])).toThrow();
  }

  /** The start as the host lays it out: the base is decided, then the lane is cut. */
  async function start(fields: { metadata?: Record<string, unknown>; fromBranch?: string } = {}) {
    const item = await itemLandingOn('feat/order', managed);
    return layOut(
      item.id,
      {
        kind: 'worktree',
        landing: 'feat/order',
        baseOverride: 'main',
        ...(fields.fromBranch ? { fromBranch: fields.fromBranch } : {}),
      },
      fields.metadata
    );
  }

  async function layOut(
    itemId: string | null,
    prepared: Parameters<typeof landingLane>[3],
    metadata: Record<string, unknown> = {},
    userId?: string
  ) {
    const host = createSqlWorkflowHost();
    const run = {
      id: crypto.randomUUID(),
      workflow_name: 'build',
      item_id: itemId,
      user_id: userId ?? (await user('connected', 'user-token')),
      files_retired_at: null,
      metadata,
    };
    const { lane, landing, baseOverride, remoteIdentity } = await landingLane(
      host,
      managed,
      run,
      prepared,
      mutating
    );
    return executionLane(host, {
      run,
      lane,
      landing,
      remoteIdentity,
      startCommit: await definitionsStartCommit(
        { ...run, parent_run_id: null, codebase_id: null },
        managed,
        {
          baseOverride,
          remoteIdentity,
        }
      ),
      codebase: managed,
      cwd: clone,
      platformType: 'cli',
      setupExecutor: async () => undefined,
    });
  }

  test("leaves a managed clone's own checkout where it was", async () => {
    const before = git(clone, ['rev-parse', 'HEAD']);

    const lane = await start();

    expect(lane).toMatchObject({ cutFromCommit: landingCommit, resolvedBaseBranch: 'feat/order' });
    expect(git(clone, ['rev-parse', 'HEAD'])).toBe(before);
    expect(git(clone, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
  }, 30_000);

  test("reads the remote with the run user's credential, not the process's", async () => {
    answerOnlyTheRunUser();

    expect((await start()).cutFromCommit).toBe(landingCommit);
  }, 30_000);

  test('a start on no landing branch, for a connected user, needs neither the host token nor the App', async () => {
    // No default branch, so the base is also read from the remote, before the cut.
    managed = {
      ...managed,
      default_branch: null,
      repository_url: 'https://github.com/acme/widgets',
    };
    const commit = git(clone, ['rev-parse', 'HEAD']);
    const captured = join(root, 'captured');
    await mkdir(join(captured, '.archon', 'workflows'), { recursive: true });
    await writeFile(join(captured, '.archon', 'workflows', 'build.yaml'), 'name: build\n');
    const loadConfig = async () => ({
      assistant: 'claude' as const,
      assistants: { claude: {}, codex: {} },
      commands: {},
    });
    const source = await prepareWorkflowSource(
      { loadConfig },
      {
        sourceRoot: captured,
        definitions: {
          from: 'base',
          remote: 'origin',
          branch: 'main',
          commit,
          merge_base: commit,
          checkout: clone,
          local_files: [],
        },
      }
    );
    answerOnlyTheRunUser();
    const getInstallationToken = mock(async (): Promise<string> => {
      throw new Error('the App is not installed on acme/widgets');
    });
    registerGitHubAppAuthProvider({ getInstallationToken } as unknown as IGitHubAppAuthProvider);
    try {
      const lane = await layOut(
        null,
        { kind: 'worktree' },
        { workflow_source: preparedWorkflowSourceRecord(source, {}) }
      );

      expect(lane).toMatchObject({ cutFromCommit: commit, resolvedBaseBranch: 'main' });
      expect(getInstallationToken).not.toHaveBeenCalled();
    } finally {
      registerGitHubAppAuthProvider(null);
      await disposeWorkflowSource({ captureRoot: source.anchor.root });
    }
  }, 30_000);

  test("with no base named, detects it with the run user's credential, not the process's", async () => {
    managed = { ...managed, default_branch: null };
    answerOnlyTheRunUser();

    expect(await layOut(null, { kind: 'worktree' })).toMatchObject({ resolvedBaseBranch: 'main' });
  }, 30_000);

  test('a cut an unconnected user cannot read the remote for names the connect step', async () => {
    answerOnlyTheRunUser();
    const unconnected = await user('unconnected');

    await expect(layOut(null, { kind: 'worktree' }, {}, unconnected)).rejects.toThrow(
      /`archon auth github`.*Web UI Settings page/
    );
  }, 30_000);

  test("fetches a pull request's head with the run user's credential", async () => {
    const project = codebase.default_cwd;
    git(project, ['commit', '-q', '--allow-empty', '-m', 'contributor work']);
    const head = git(project, ['rev-parse', 'HEAD']);
    git(project, ['push', '-q', 'origin', 'HEAD:refs/pull/7/head']);
    answerOnlyTheRunUser();

    const lane = await start({
      fromBranch: head,
      metadata: {
        pr_head: {
          pr: { repo: { host: 'github.com', path: 'acme/widgets' }, number: 7 },
          commit: head,
          ref: 'refs/pull/7/head',
        },
      },
    });

    expect(git(lane.cwd, ['rev-parse', 'HEAD'])).toBe(head);
  }, 30_000);
});
