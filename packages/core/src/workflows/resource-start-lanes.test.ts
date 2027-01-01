import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContainerBackend } from '@archon/isolation';
import type { IsolationEnvironmentRow } from '@archon/isolation/types';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { Codebase } from '../schemas/codebase';
import type { WorkflowHost } from './host-store';
import {
  assertLaneStartable,
  bindingIsolation,
  executionLane,
  executionLaneOptions,
  handoffIsolation,
} from './resource-start-lanes';

const isolation = await import('@archon/isolation');

const track = trackTempRoots();

const HANDOFF = { runId: 'build-run', branch: 'archon/task-build', commit: 'c'.repeat(40) };
const REPO = { kind: 'repo', name: 'acme/widgets', storage_key: null } as Codebase;
const workflow = (fields: Partial<ResolvedWorkflow>) =>
  ({ name: 'stage', ...fields }) as ResolvedWorkflow;

describe('the lane of a start on a handed-off checkout', () => {
  test('a read-only stage is cut at the commit, on a branch of its own', () => {
    expect(handoffIsolation(HANDOFF, workflow({ mutates_checkout: false }), REPO)).toEqual({
      isolation: { kind: 'worktree', fromBranch: HANDOFF.commit },
      lane: 'copy',
    });
  });

  test('a stage that changes its checkout continues on the branch', () => {
    expect(handoffIsolation(HANDOFF, workflow({}), REPO)).toEqual({
      isolation: { kind: 'worktree', branch: HANDOFF.branch },
      lane: 'continue',
    });
  });

  test.each([
    ['a folder project', workflow({}), { ...REPO, kind: 'folder' } as Codebase],
    ['a stage pinned in place', workflow({ worktree: { enabled: false } }), REPO],
  ])('%s is refused', (_label, target, codebase) => {
    expect(() => handoffIsolation(HANDOFF, target, codebase)).toThrow(HANDOFF.runId);
  });
});

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

describe('what a lane tells the engine about its checkout', () => {
  test('a worktree lane, a handed-on one included, names its registered environment', () => {
    expect(
      executionLaneOptions({ cwd: '/wt/build', envId: 'env-1', resolvedBaseBranch: 'dev' }, {})
    ).toEqual({ ownedWorktree: undefined, worktreeEnvId: 'env-1', resolvedBaseBranch: 'dev' });
  });

  test('an in-place lane names none', () => {
    expect(executionLaneOptions({ cwd: '/repo' }, {}).worktreeEnvId).toBeUndefined();
  });
});

describe('a continue hand-off', () => {
  // The environment now registered at the source run's path is on another branch, while
  // the handed-off branch still sits at the handed-off commit.
  test('is refused when the checkout at the source path is on another branch', async () => {
    const root = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-continue-lane-'))));
    const repo = join(root, 'repo');
    const worktree = join(root, 'lane');
    Bun.spawnSync(['git', 'init', '-q', '--initial-branch=main', repo]);
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(repo, 'a.txt'), 'a');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'a');
    git(repo, 'branch', 'handed');
    git(repo, 'worktree', 'add', '-qb', 'other', worktree);
    const handoff = {
      runId: 'build-run',
      branch: 'handed',
      commit: git(repo, 'rev-parse', 'HEAD'),
    };
    const env = {
      id: 'env-1',
      provider: 'worktree',
      status: 'active',
      codebase_id: 'codebase',
      working_path: worktree,
      branch_name: 'other',
      workflow_type: 'task',
      workflow_id: 'other',
      metadata: {},
    } as unknown as IsolationEnvironmentRow;
    const source = {
      id: handoff.runId,
      status: 'completed',
      codebase_id: 'codebase',
      working_path: worktree,
      started_at: new Date(),
      completed_at: new Date(),
    } as WorkflowRun;
    const host = {
      deps: {
        store: {
          getWorkflowRun: async (id: string) => (id === source.id ? source : null),
        },
      },
      records: {
        isolation: {
          findLatestByCodebaseAndWorkingPath: async () => env,
          getById: async () => env,
          updateMetadata: async () => undefined,
        },
      },
    } as unknown as WorkflowHost;
    const started = executionLane(host, {
      run: {
        id: 'started-run',
        workflow_name: 'build',
        user_id: null,
        files_retired_at: null,
        metadata: { checkout_handoff: { ...handoff, lane: 'continue' } },
      },
      lane: { kind: 'worktree', branch: handoff.branch },
      landing: undefined,
      remoteIdentity: async () => ({ env: process.env, user: 'none' }),
      codebase: { ...REPO, id: 'codebase', default_cwd: repo } as Codebase,
      cwd: repo,
      platformType: 'cli',
      setupExecutor: (async () => undefined) as never,
    });
    await expect(started).rejects.toThrow(handoff.runId);
  });

  // A missing branch is the refusal's own finding; a repository git cannot read is git's.
  test.each([
    ['moved', undefined],
    ['missing', undefined],
    ['unreadable', { name: 'GitFailure', code: 128 }],
  ])('a hand-off whose branch is %s is refused, naming the run', async (state, cause) => {
    const repo = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-handoff-'))));
    git(repo, 'init', '-q');
    git(
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'a'
    );
    if (state !== 'missing') git(repo, 'branch', HANDOFF.branch);
    if (state === 'unreadable') writeFileSync(join(repo, '.git', 'config'), '[invalid');

    const refusal = await executionLane({} as WorkflowHost, {
      run: {
        id: 'started-run',
        workflow_name: 'check',
        user_id: null,
        files_retired_at: null,
        metadata: { checkout_handoff: { ...HANDOFF, lane: 'copy' } },
      },
      lane: { kind: 'in-place' },
      landing: undefined,
      remoteIdentity: async () => ({ env: process.env, user: 'none' }),
      codebase: { ...REPO, id: 'codebase', default_cwd: repo } as Codebase,
      cwd: repo,
      platformType: 'cli',
      setupExecutor: (async () => undefined) as never,
    }).catch((error: unknown) => error);

    if (!(refusal instanceof Error)) throw new Error('The hand-off was accepted');
    expect(refusal.message).toContain(HANDOFF.branch);
    expect(refusal.message).toContain(HANDOFF.runId);
    if (cause) expect(refusal.cause).toMatchObject(cause);
    else expect(refusal.cause).toBeUndefined();
  });
});

describe("a start on a pull request's head", () => {
  // The head lives only under the forge's ref on the remote, and the contributor pushes
  // again after the start read it: the run still works at the head it recorded.
  test('cuts a worktree of its own at the recorded head, after the head moved on', async () => {
    const root = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-pr-head-lane-'))));
    const previousHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = join(root, 'home');
    const remote = join(root, 'remote');
    const repo = join(root, 'repo');
    Bun.spawnSync(['git', 'init', '-q', '--initial-branch=main', remote]);
    git(remote, 'config', 'user.name', 'Test');
    git(remote, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(remote, 'a.txt'), 'a');
    git(remote, 'add', '.');
    git(remote, 'commit', '-qm', 'a');
    Bun.spawnSync(['git', 'clone', '-q', remote, repo]);
    git(remote, 'commit', '-q', '--allow-empty', '-m', 'contributor work');
    const read = git(remote, 'rev-parse', 'HEAD');
    git(remote, 'commit', '-q', '--allow-empty', '-m', 'pushed after the read');
    git(remote, 'update-ref', 'refs/pull/7/head', 'HEAD');
    git(remote, 'reset', '-q', '--hard', 'HEAD~2');
    const prHead = {
      pr: { repo: { host: 'github.com', path: 'acme/widgets' }, number: 7 },
      commit: read,
      ref: 'refs/pull/7/head',
    };
    const host = {
      records: {
        isolation: {
          listActive: async () => [],
          create: async (row: object) => ({ id: 'env-1', ...row }),
        },
      },
    } as unknown as WorkflowHost;
    try {
      const lane = await executionLane(host, {
        run: {
          id: 'inspect-run',
          workflow_name: 'inspect',
          user_id: null,
          files_retired_at: null,
          metadata: { pr_head: prHead },
        },
        lane: { kind: 'worktree', fromBranch: read },
        landing: undefined,
        remoteIdentity: async () => ({ env: process.env, user: 'none' }),
        codebase: { ...REPO, id: 'codebase', default_cwd: repo } as Codebase,
        cwd: repo,
        platformType: 'cli',
        setupExecutor: (async () => undefined) as never,
      });

      expect(git(lane.cwd, 'rev-parse', 'HEAD')).toBe(read);
      expect(git(lane.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
      expect(lane.cutFromCommit).toBe(read);
    } finally {
      if (previousHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = previousHome;
    }
  });
});

describe('the lane a binding start is prepared with', () => {
  const FOLDER = { kind: 'folder', name: 'ops', default_cwd: '/ops' } as Codebase;
  const lane = async (
    container: boolean | undefined,
    target: ResolvedWorkflow,
    codebase: Codebase,
    config: object = {}
  ) => {
    const preflight = spyOn(isolation, 'dockerPreflight').mockResolvedValue(undefined);
    try {
      const host = { deps: { loadConfig: async () => config } } as unknown as WorkflowHost;
      const intent = {
        launch: { isolation: { kind: 'default' as const } },
        startOverrides: container === undefined ? {} : { container },
      } as Parameters<typeof bindingIsolation>[1];
      return await bindingIsolation(host, intent, target, codebase);
    } finally {
      preflight.mockRestore();
    }
  };
  const configOn = { container: { enabled: true } };

  test.each([
    ["the start's choice", true, workflow({}), {}],
    ["the workflow's container.enabled", undefined, workflow({ container: { enabled: true } }), {}],
    ["the config's container.enabled", undefined, workflow({}), configOn],
  ])('a folder project runs in a container on %s', async (_label, override, target, config) => {
    expect(await lane(override, target, FOLDER, config)).toEqual({ kind: 'container' });
  });

  test("the start's own false keeps it on the host over the config", async () => {
    expect(await lane(false, workflow({}), FOLDER, configOn)).toEqual({ kind: 'in-place' });
  });

  test('a git project refuses an explicit container and ignores its container config', async () => {
    await expect(lane(true, workflow({}), REPO)).rejects.toThrow(
      'Container isolation is for folder projects'
    );
  });

  test('a container lane this host cannot run is refused before admission', async () => {
    const preflight = spyOn(isolation, 'dockerPreflight').mockRejectedValue(
      new isolation.IsolationFailure('docker_unreachable', 'Cannot connect to the Docker daemon.')
    );
    try {
      await expect(
        assertLaneStartable(
          { kind: 'container' },
          FOLDER,
          { container: { image: 'mine:1' } },
          FOLDER.default_cwd
        )
      ).rejects.toThrow('Cannot connect to the Docker daemon.');
      expect(preflight).toHaveBeenCalledWith('mine:1');
    } finally {
      preflight.mockRestore();
    }
  });

  test('a container lane gives the engine its container, and no worktree', () => {
    const backend = {} as ContainerBackend;
    const options = executionLaneOptions(
      {
        cwd: '/ops',
        container: {
          backend,
          envId: 'env-1',
          execContext: { kind: 'container', containerName: 'c', cwd: '/ops' } as never,
        },
      },
      workflow({ container: { write_back: 'auto' } })
    );
    expect(options.worktreeEnvId).toBeUndefined();
    expect(options.container).toEqual({ envId: 'env-1', writeBack: 'auto', backend });
    expect(options.execContext).toMatchObject({ kind: 'container' });
  });
});

describe('the start point of a worktree lane', () => {
  /** A repository with no remote and one commit, and a clone of it that also has `only-here`. */
  function launchedFromClone() {
    const root = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-start-point-'))));
    const repo = join(root, 'repo');
    const clone = join(root, 'clone');
    git(root, 'init', '-q', '--initial-branch=main', repo);
    git(
      repo,
      ...['-c', 'user.name=Test', '-c', 'user.email=test@example.com'],
      ...['commit', '-q', '--allow-empty', '-m', 'a']
    );
    git(root, 'clone', '-q', repo, clone);
    git(clone, 'branch', 'only-here');
    return { codebase: { ...REPO, default_cwd: repo } as Codebase, clone };
  }

  test.each([
    ['a generated branch', {}],
    ['a named branch', { branch: 'fix' }],
  ])('that names no commit is refused before admission on %s', async (_label, named) => {
    const { codebase, clone } = launchedFromClone();
    const lane = { kind: 'worktree' as const, ...named, fromBranch: 'missing' };
    await expect(assertLaneStartable(lane, codebase, undefined, clone)).rejects.toMatchObject({
      kind: 'start_commit_missing',
    });
  });

  test('that only the clone it launches from has is not refused', async () => {
    const { codebase, clone } = launchedFromClone();
    const lane = { kind: 'worktree' as const, fromBranch: 'only-here' };
    await assertLaneStartable(lane, codebase, undefined, clone);
  });
});

describe("a conversation's checkout", () => {
  /** A repository with a worktree on `branch`, registered as a thread's environment. */
  function threadCheckout(branch: string) {
    const root = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-thread-lane-'))));
    const repo = join(root, 'repo');
    const worktree = join(root, 'thread');
    Bun.spawnSync(['git', 'init', '-q', '--initial-branch=main', repo]);
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(repo, 'a.txt'), 'a');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'a');
    git(repo, 'worktree', 'add', '-qb', branch, worktree);
    const codebase = { ...REPO, id: 'codebase', default_cwd: repo } as Codebase;
    // Created by chat's own resolver before starts moved onto runStart: a `thread` row keyed by
    // the conversation, which no task lookup by branch would find.
    const env = {
      id: 'env-thread',
      provider: 'worktree',
      status: 'active',
      codebase_id: codebase.id,
      working_path: worktree,
      branch_name: branch,
      workflow_type: 'thread',
      workflow_id: 'C1:1700000000.000100',
      metadata: {},
    } as unknown as IsolationEnvironmentRow;
    return { codebase, env, worktree };
  }

  const conversationStart = (conversation: string, requested = { kind: 'default' as const }) =>
    ({
      launch: { isolation: requested },
      startOverrides: { message: '', conversation },
    }) as Parameters<typeof bindingIsolation>[1];

  test('a start for a conversation bound to a worktree works in it, named by its branch', async () => {
    const { codebase, env } = threadCheckout('thread-c1');
    const conversations = {
      getConversationById: async (id: string) =>
        id === 'conv-1' ? { id, codebase_id: codebase.id, isolation_env_id: env.id } : null,
    };
    const host = {
      deps: { loadConfig: async () => ({}) },
      records: { conversations, isolation: { getById: async () => env } },
    } as unknown as WorkflowHost;
    expect(
      await bindingIsolation(host, conversationStart('conv-1'), workflow({}), codebase)
    ).toEqual({ kind: 'worktree', branch: 'thread-c1' });
    // On another project, or with a checkout the start names itself, the binding is not read.
    const elsewhere = { ...codebase, id: 'other' } as Codebase;
    expect(
      await bindingIsolation(host, conversationStart('conv-1'), workflow({}), elsewhere)
    ).toEqual({ kind: 'worktree' });
    expect(
      await bindingIsolation(
        host,
        conversationStart('conv-1', { kind: 'worktree', branch: 'fix' } as never),
        workflow({}),
        codebase
      )
    ).toEqual({ kind: 'worktree', branch: 'fix' });
  });

  test('a named branch reuses the worktree on it whichever start created it', async () => {
    const { codebase, env, worktree } = threadCheckout('thread-c1');
    const host = {
      records: {
        isolation: {
          findActiveByBranchName: async (id: string, branch: string) =>
            id === codebase.id && branch === env.branch_name ? env : null,
          readCheckoutHolder: async () => null,
          getById: async () => env,
          updateMetadata: async () => undefined,
        },
      },
    } as unknown as WorkflowHost;
    const lane = await executionLane(host, {
      run: {
        id: 'second-run',
        workflow_name: 'build',
        user_id: null,
        files_retired_at: null,
        metadata: {},
      },
      lane: { kind: 'worktree', branch: 'thread-c1' },
      landing: undefined,
      remoteIdentity: async () => ({ env: process.env, user: 'none' }),
      codebase,
      cwd: codebase.default_cwd,
      platformType: 'slack',
      setupExecutor: (async () => undefined) as never,
    });
    expect(lane).toMatchObject({ cwd: worktree, envId: env.id });
  });
});
