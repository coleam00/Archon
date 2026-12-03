// @archon-test-isolated
/**
 * Tests for between-run continuation adoption resolution (#2747).
 *
 * The resolver's whole contract is fail-loud: every refusal names the operator's
 * next action and NONE of them degrade to a fresh start. The database boundary
 * is mocked and the filesystem/git seams are injected; the lane decision logic
 * is what is under test.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IsolationEnvironmentRow } from '@archon/isolation';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { execFileAsync, toBranchName } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import { setPlatformPolicies } from '../platforms/registry';
import {
  resolveRegisteredWorktree,
  resolveWorkflowAdoption,
  WorkflowAdoptionError,
  type ResolveWorkflowAdoptionArgs,
} from './workflow-adoption';

function runRow(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    origin: { conversationId: 'conv-1' },
    id: 'run-1',
    workflow_name: 'implement',
    conversation_id: 'conv-1',
    parent_conversation_id: null,
    codebase_id: 'cb-1',
    status: 'failed',
    outcome: 'failed',
    completed_outcome: null,
    user_message: '',
    metadata: {},
    active_phase_started_at: null,
    started_at: new Date(),
    completed_at: new Date(),
    last_activity_at: new Date(),
    working_path: '/ws/repo/.worktrees/run-1',
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: '/root/artifacts',
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
    ...overrides,
  };
}

// Injection seam defaults: only the reused worktree "exists on disk" and only
// 'alive-branch' verifies in the fake git.
const baseArgs = {
  codebaseId: 'cb-1',
  codebasePath: '/ws/repo',
  codebaseKind: 'repo' as const,
};

function envRow(overrides: Partial<IsolationEnvironmentRow> = {}): IsolationEnvironmentRow {
  return {
    id: 'env-1',
    codebase_id: 'cb-1',
    workflow_type: 'task',
    workflow_id: 'run-1',
    provider: 'worktree',
    working_path: '/ws/repo/.worktrees/run-1',
    branch_name: 'impl-branch',
    status: 'active',
    created_at: new Date(),
    created_by_platform: 'cli',
    created_by_user_id: null,
    metadata: {},
    ...overrides,
  };
}

function makeDeps(
  overrides: {
    run?: WorkflowRun | null;
    activeHolder?: WorkflowRun | null;
    environment?: IsolationEnvironmentRow | null;
  } = {}
): NonNullable<ResolveWorkflowAdoptionArgs['deps']> {
  return {
    existsSync: (p: string): boolean => p === '/ws/repo/.worktrees/run-1',
    branchExists: async (_repo: string, branch: string) => branch === 'alive-branch',
    currentBranch: async (): Promise<string | null> => 'impl-branch',
    getRun: async () => overrides.run ?? null,
    getActiveRunByPath: async () => overrides.activeHolder ?? null,
    findEnvironmentByPath: async () => overrides.environment ?? null,
  };
}

describe('resolveWorkflowAdoption', () => {
  test('refuses an unknown run, naming the id', async () => {
    await expect(
      resolveWorkflowAdoption({ ...baseArgs, adoptedRunId: 'nope', deps: makeDeps() })
    ).rejects.toThrow(/no workflow run 'nope' exists/);
  });

  test('refuses a live run with a respond/resume/abandon pointer', async () => {
    const deps = makeDeps({ run: runRow({ id: 'live', status: 'running', completed_at: null }) });
    const err = await resolveWorkflowAdoption({
      ...baseArgs,
      adoptedRunId: 'live',
      deps,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkflowAdoptionError);
    expect((err as Error).message).toMatch(/still running/);
    expect((err as Error).message).toMatch(/abandon/);
  });

  test('refuses a cross-codebase adoption', async () => {
    await expect(
      resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        codebaseId: 'cb-other',
        deps: makeDeps({ run: runRow() }),
      })
    ).rejects.toThrow(/different project/);
  });

  test('refuses adoption when either codebase identity is missing', async () => {
    await expect(
      resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        codebaseId: null,
        deps: makeDeps({ run: runRow() }),
      })
    ).rejects.toThrow(/different project/);
    await expect(
      resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        deps: makeDeps({ run: runRow({ codebase_id: null }) }),
      })
    ).rejects.toThrow(/different project/);
  });

  test('refuses container-backed runs in v1', async () => {
    await expect(
      resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        containerRequested: true,
        deps: makeDeps({ run: runRow() }),
      })
    ).rejects.toThrow(/Container-backend runs cannot adopt/);
  });

  test('reuses the live worktree when it still exists on disk', async () => {
    const lane = (
      await resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        deps: makeDeps({ run: runRow(), environment: envRow() }),
      })
    ).lane;
    expect(lane).toEqual({
      kind: 'reuse-worktree',
      environment: expect.objectContaining({
        id: 'env-1',
        working_path: '/ws/repo/.worktrees/run-1',
      }),
    });
  });

  test('refuses a surviving worktree that moved off its recorded branch', async () => {
    const inspectedPaths: string[] = [];
    await expect(
      resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        deps: {
          ...makeDeps({ run: runRow(), environment: envRow() }),
          currentBranch: async (path): Promise<string | null> => {
            inspectedPaths.push(path);
            return path === '/ws/repo/.worktrees/run-1' ? 'other-branch' : 'impl-branch';
          },
        },
      })
    ).rejects.toThrow(/recorded on branch 'impl-branch' but is now on 'other-branch'/);
    expect(inspectedPaths).toEqual(['/ws/repo/.worktrees/run-1']);
  });

  test('refuses a surviving worktree at detached HEAD', async () => {
    await expect(
      resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        deps: {
          ...makeDeps({ run: runRow(), environment: envRow() }),
          currentBranch: async (): Promise<string | null> => null,
        },
      })
    ).rejects.toThrow(/detached HEAD/);
  });

  test('preserves an unexpected branch-inspection failure', async () => {
    await expect(
      resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        deps: {
          ...makeDeps({ run: runRow(), environment: envRow() }),
          currentBranch: async (): Promise<string | null> => {
            throw new Error('git probe timed out');
          },
        },
      })
    ).rejects.toThrow(/git probe timed out/);
  });

  test('refuses reuse when another LIVE run holds the same path', async () => {
    const err = await resolveWorkflowAdoption({
      ...baseArgs,
      adoptedRunId: 'run-1',
      deps: makeDeps({
        run: runRow(),
        environment: envRow(),
        activeHolder: runRow({ id: 'other-run', status: 'running' }),
      }),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkflowAdoptionError);
    expect((err as Error).message).toMatch(/held by live run 'other-run'/);
  });

  test('checks out the adopted branch when the worktree is gone', async () => {
    // Worktree deleted: env row destroyed AND nothing on disk. The branch survives.
    const lane = (
      await resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        deps: makeDeps({
          run: runRow({ working_path: '/ws/repo/.worktrees/vanished' }),
          environment: envRow({
            id: 'env-gone',
            working_path: '/ws/repo/.worktrees/vanished',
            branch_name: 'alive-branch',
            status: 'destroyed',
          }),
        }),
      })
    ).lane;
    expect(lane).toEqual({
      kind: 'checkout-branch',
      taskBranch: { kind: 'existing', branch: toBranchName('alive-branch') },
    });
  });

  test("bounds estate history by the adopted run's completion upper bound", async () => {
    const startedAt = new Date('2026-08-25T09:00:00.000Z');
    const completedAt = new Date('2026-08-25T12:00:00.000Z');
    const lookupCalls: Array<{ codebaseId: string; workingPath: string; cutoff: Date }> = [];
    const lane = (
      await resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        deps: {
          ...makeDeps({
            run: runRow({
              working_path: '/ws/repo/.worktrees/vanished',
              active_phase_started_at: null,
              started_at: startedAt,
              completed_at: completedAt,
            }),
          }),
          findEnvironmentByPath: async (codebaseId, workingPath, cutoff) => {
            lookupCalls.push({ codebaseId, workingPath, cutoff });
            return envRow({
              working_path: workingPath,
              branch_name:
                cutoff.getTime() === completedAt.getTime() ? 'alive-branch' : 'later-branch',
              status: 'destroyed',
            });
          },
        },
      })
    ).lane;

    expect(lookupCalls).toEqual([
      {
        codebaseId: 'cb-1',
        workingPath: '/ws/repo/.worktrees/vanished',
        cutoff: completedAt,
      },
    ]);
    expect(lane).toEqual({
      kind: 'checkout-branch',
      taskBranch: { kind: 'existing', branch: toBranchName('alive-branch') },
    });
  });

  test('falls back to start time when completed_at is unset', async () => {
    const startedAt = new Date('2026-08-25T09:00:00.000Z');
    const lookupCalls: Array<{ codebaseId: string; workingPath: string; cutoff: Date }> = [];
    const lane = (
      await resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        deps: {
          ...makeDeps({
            run: runRow({
              working_path: '/ws/repo/.worktrees/vanished',
              active_phase_started_at: null,
              started_at: startedAt,
              completed_at: null,
            }),
          }),
          findEnvironmentByPath: async (codebaseId, workingPath, cutoff) => {
            lookupCalls.push({ codebaseId, workingPath, cutoff });
            return envRow({
              working_path: workingPath,
              branch_name:
                cutoff.getTime() === startedAt.getTime() ? 'alive-branch' : 'later-branch',
              status: 'destroyed',
            });
          },
        },
      })
    ).lane;

    expect(lookupCalls).toEqual([
      {
        codebaseId: 'cb-1',
        workingPath: '/ws/repo/.worktrees/vanished',
        cutoff: startedAt,
      },
    ]);
    expect(lane).toEqual({
      kind: 'checkout-branch',
      taskBranch: { kind: 'existing', branch: toBranchName('alive-branch') },
    });
  });

  test('refuses when neither worktree nor branch survives', async () => {
    const err = await resolveWorkflowAdoption({
      ...baseArgs,
      adoptedRunId: 'run-1',
      deps: makeDeps({
        run: runRow({ working_path: '/ws/repo/.worktrees/vanished' }),
        environment: envRow({
          id: 'env-gone',
          working_path: '/ws/repo/.worktrees/vanished',
          branch_name: 'deleted-branch',
          status: 'destroyed',
        }),
      }),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkflowAdoptionError);
    expect((err as Error).message).toMatch(/neither its worktree nor its branch 'deleted-branch'/);
  });

  test('adopts with a fresh worktree when a completed run explicitly released its clean worktree', async () => {
    const lane = (
      await resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        deps: makeDeps({
          run: runRow({
            status: 'completed',
            outcome: 'failed',
            completed_outcome: 'failed',
            working_path: '/ws/repo/.worktrees/released',
            metadata: {
              owned_worktree: {
                envId: 'env-released',
                creationId: '00000000-0000-4000-8000-000000000001',
              },
              worktree_disposition: { disposition: 'release' },
            },
          }),
          environment: envRow({
            id: 'env-released',
            working_path: '/ws/repo/.worktrees/released',
            branch_name: 'deleted-branch',
            status: 'destroyed',
          }),
        }),
      })
    ).lane;
    expect(lane).toEqual({ kind: 'fresh-worktree' });
  });

  test('refuses a fresh-worktree lane when the definition it will run disables worktrees', async () => {
    const releasedDeps = makeDeps({
      run: runRow({
        status: 'completed',
        working_path: '/ws/repo/.worktrees/released',
        metadata: {
          owned_worktree: {
            envId: 'env-released',
            creationId: '00000000-0000-4000-8000-000000000001',
          },
          worktree_disposition: { disposition: 'release' },
        },
      }),
      environment: envRow({
        id: 'env-released',
        working_path: '/ws/repo/.worktrees/released',
        branch_name: 'deleted-branch',
        status: 'destroyed',
      }),
    });
    await expect(
      resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        requested: { name: 'implement', worktree: { enabled: false } },
        deps: releasedDeps,
      })
    ).rejects.toThrow(/target workflow disables worktrees/);
  });

  test('judges a surviving-branch lane by the branch copy, not the registered checkout copy', async () => {
    const branchLaneDeps = () =>
      makeDeps({
        run: runRow({ working_path: '/ws/repo/.worktrees/vanished' }),
        environment: envRow({
          working_path: '/ws/repo/.worktrees/vanished',
          branch_name: 'alive-branch',
          status: 'destroyed',
        }),
      });
    // The registered checkout enables worktrees, the branch the run executes disables them:
    // admitting this lane would leave the run in the parent checkout.
    await expect(
      resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        requested: { name: 'implement', worktree: { enabled: true } },
        deps: {
          ...branchLaneDeps(),
          readEffectiveWorkflow: async lane => {
            expect(lane.kind).toBe('checkout-branch');
            return { worktree: { enabled: false } };
          },
        },
      })
    ).rejects.toThrow(/target workflow disables worktrees/);

    // The reverse: the registered checkout disables them but the branch enables them, so
    // the run does get worktree isolation and the adoption is honoured.
    const lane = (
      await resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        requested: { name: 'implement', worktree: { enabled: false } },
        deps: {
          ...branchLaneDeps(),
          readEffectiveWorkflow: async () => ({ worktree: { enabled: true } }),
        },
      })
    ).lane;
    expect(lane.kind).toBe('checkout-branch');
  });

  test('falls back to the registered checkout copy when the lane source has no such workflow', async () => {
    await expect(
      resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        requested: { name: 'implement', worktree: { enabled: false } },
        deps: {
          ...makeDeps({
            run: runRow({ working_path: '/ws/repo/.worktrees/vanished' }),
            environment: envRow({
              working_path: '/ws/repo/.worktrees/vanished',
              branch_name: 'alive-branch',
              status: 'destroyed',
            }),
          }),
          readEffectiveWorkflow: async () => undefined,
        },
      })
    ).rejects.toThrow(/target workflow disables worktrees/);
  });

  test('still refuses missing branch when worktree_disposition is retained rather than release', async () => {
    const err = await resolveWorkflowAdoption({
      ...baseArgs,
      adoptedRunId: 'run-1',
      deps: makeDeps({
        run: runRow({
          status: 'completed',
          working_path: '/ws/repo/.worktrees/vanished',
          metadata: {
            owned_worktree: {
              envId: 'env-kept',
              creationId: '00000000-0000-4000-8000-000000000002',
            },
            worktree_disposition: { disposition: 'retained', reason: 'unpushed_commits' },
          },
        }),
        environment: envRow({
          id: 'env-kept',
          working_path: '/ws/repo/.worktrees/vanished',
          branch_name: 'deleted-branch',
          status: 'destroyed',
        }),
      }),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkflowAdoptionError);
    expect((err as Error).message).toMatch(/neither its worktree nor its branch 'deleted-branch'/);
  });

  test('folder projects adopt provenance-only, no lane', async () => {
    const lane = (
      await resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        codebaseKind: 'folder',
        deps: makeDeps({ run: runRow() }),
      })
    ).lane;
    expect(lane).toEqual({ kind: 'in-place' });
    await expect(
      resolveWorkflowAdoption({
        ...baseArgs,
        adoptedRunId: 'run-1',
        requested: { name: 'implement', worktree: { enabled: false } },
        codebaseKind: 'folder',
        deps: makeDeps({ run: runRow() }),
      })
    ).resolves.toMatchObject({ lane: { kind: 'in-place' } });
  });
});

test.each(['token', 'legacy', 'destroyed'] as const)(
  'reuse lane refuses a same-path %s registration replaced after selection',
  async kind => {
    const selected = envRow({
      metadata: kind === 'token' ? { worktree_registration_id: 'selected' } : {},
    });
    const { lane } = await resolveWorkflowAdoption({
      ...baseArgs,
      adoptedRunId: 'run-1',
      deps: makeDeps({ run: runRow(), environment: selected }),
    });
    if (lane.kind !== 'reuse-worktree') throw new Error('Expected reuse');
    await expect(
      resolveRegisteredWorktree(
        {
          getById: async () => ({
            ...selected,
            ...(kind === 'destroyed'
              ? { status: 'destroyed' as const }
              : {
                  metadata:
                    kind === 'token'
                      ? { worktree_registration_id: 'replacement' }
                      : { legacy: true },
                }),
          }),
        },
        lane
      )
    ).rejects.toThrow('changed during adoption');
  }
);

/**
 * Two real source versions with opposite pins: the registered checkout's copy must not
 * decide a lane that executes the branch's, or admission accepts an adoption the run then
 * silently drops for the parent checkout.
 */
describe('effective worktree policy of a real branch', () => {
  const previousHome = process.env.ARCHON_HOME;
  let base: string;

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
    await removeTempTree(base);
  });

  async function seedRepo(mainPin: boolean, branchPin: boolean) {
    base = await mkdtemp(join(tmpdir(), 'archon-adoption-pin-'));
    process.env.ARCHON_HOME = join(base, 'home');
    setPlatformPolicies([]);
    const repo = join(base, 'repo');
    const workflows = join(repo, '.archon', 'workflows');
    await mkdir(workflows, { recursive: true });
    const git = (...args: string[]) => execFileAsync('git', args, { cwd: repo });
    const commit = async (pin: boolean) => {
      await writeFile(
        join(workflows, 'implement.yaml'),
        `name: implement\ndescription: Adoption pin fixture\nworktree:\n  enabled: ${pin}\nnodes:\n  - id: do\n    bash: echo hi\n`
      );
      await git('add', '-A');
      await git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'pin');
    };
    await git('init', '-q', '-b', 'main');
    await commit(mainPin);
    await git('checkout', '-qb', 'impl-branch');
    await commit(branchPin);
    await git('checkout', '-q', 'main');
    return {
      repo,
      deps: {
        getRun: async () => runRow(),
        getActiveRunByPath: async () => null,
        findEnvironmentByPath: async () =>
          envRow({
            working_path: '/ws/repo/.worktrees/run-1',
            branch_name: 'impl-branch',
            status: 'destroyed',
          }),
      },
    };
  }

  test('refuses when only the branch copy disables worktrees', async () => {
    const { repo, deps } = await seedRepo(true, false);
    await expect(
      resolveWorkflowAdoption({
        adoptedRunId: 'run-1',
        codebaseId: 'cb-1',
        codebasePath: repo,
        codebaseKind: 'repo',
        requested: { name: 'implement', worktree: { enabled: true } },
        deps,
      })
    ).rejects.toThrow(/target workflow disables worktrees/);
  });

  test('admits when the branch copy enables worktrees though the checkout copy declines', async () => {
    const { repo, deps } = await seedRepo(false, true);
    const lane = (
      await resolveWorkflowAdoption({
        adoptedRunId: 'run-1',
        codebaseId: 'cb-1',
        codebasePath: repo,
        codebaseKind: 'repo',
        requested: { name: 'implement', worktree: { enabled: false } },
        deps,
      })
    ).lane;
    expect(lane).toEqual({
      kind: 'checkout-branch',
      taskBranch: { kind: 'existing', branch: toBranchName('impl-branch') },
    });
  });
});
