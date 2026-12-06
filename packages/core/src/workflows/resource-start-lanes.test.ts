import { describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IsolationEnvironmentRow } from '@archon/isolation/types';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  ASKS_SETTLED_SOURCE_ACTOR,
  RESOURCE_START_METADATA_KEY,
  START_LIMIT_SOURCE_ACTOR,
} from '@archon/workflows/schemas/resource-start';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { Codebase } from '../schemas/codebase';
import type { WorkflowHost } from './host-store';
import { executionLane, executionLaneOptions, handoffIsolation } from './resource-start-lanes';

const track = trackTempRoots();

const HANDOFF = { runId: 'build-run', branch: 'archon/task-build', commit: 'c'.repeat(40) };
const REPO = { kind: 'repo', name: 'acme/widgets' } as Codebase;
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
      executionLaneOptions({ cwd: '/wt/build', envId: 'env-1', resolvedBaseBranch: 'dev' })
    ).toEqual({ ownedWorktree: undefined, worktreeEnvId: 'env-1', resolvedBaseBranch: 'dev' });
  });

  test('an in-place lane names none', () => {
    expect(executionLaneOptions({ cwd: '/repo' }).worktreeEnvId).toBeUndefined();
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
          getActiveWorkflowRunByPath: async () => null,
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
        metadata: { checkout_handoff: { ...handoff, lane: 'continue' } },
      },
      lane: { kind: 'worktree', branch: handoff.branch },
      codebase: { ...REPO, id: 'codebase', default_cwd: repo } as Codebase,
      cwd: repo,
      platformType: 'cli',
      setupExecutor: (async () => undefined) as never,
    });
    await expect(started).rejects.toThrow(handoff.runId);
  });
});

describe('a start a limit requested in place of a refused one', () => {
  // The refused start took the asking run's checkout, so its at-limit start did too.
  test("is refused, as the refused start would be, once the asking run's checkout is gone", async () => {
    const atLimit = '11111111-1111-4111-8111-111111111111';
    const refused = '22222222-2222-4222-8222-222222222222';
    const receipts: Record<string, { sourceActor: { source: string; id: string } }> = {
      [atLimit]: { sourceActor: { source: START_LIMIT_SOURCE_ACTOR, id: refused } },
      [refused]: { sourceActor: { source: ASKS_SETTLED_SOURCE_ACTOR, id: 'asking-run' } },
    };
    const asking = { id: 'asking-run', workflow_name: 'ask', metadata: {} } as WorkflowRun;
    const host = {
      deps: {
        store: {
          getStartReceipt: async (id: string) =>
            receipts[id] ? { id, sourceInstanceId: 'source', ...receipts[id] } : null,
          getWorkflowRun: async (id: string) => (id === asking.id ? asking : null),
        },
      },
    } as unknown as WorkflowHost;
    const started = executionLane(host, {
      run: {
        id: 'started-run',
        workflow_name: 'escalate',
        user_id: null,
        metadata: {
          [RESOURCE_START_METADATA_KEY]: { receiptId: atLimit, bindingId: 'binding' },
          checkout_handoff: { ...HANDOFF, runId: asking.id, lane: 'continue' },
        },
      },
      lane: { kind: 'worktree', branch: HANDOFF.branch },
      codebase: { ...REPO, id: 'codebase', default_cwd: '/repo' } as Codebase,
      cwd: '/repo',
      platformType: 'cli',
      setupExecutor: (async () => undefined) as never,
    });
    await expect(started).rejects.toThrow('no longer records the checkout it handed on');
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
          metadata: { pr_head: prHead },
        },
        lane: { kind: 'worktree', fromBranch: read },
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
