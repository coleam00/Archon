import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toBranchName } from '@archon/git';
import { trackTempRoots } from '@archon/paths/test-utils';
import { providerRegistry } from '@archon/providers';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { assertAdoptionWorktreePolicy, judgeAdoptionLaneWorkflow } from './adoption-lane-workflow';
import type { AdoptionLane } from './workflow-adoption';

const trackTempRoot = trackTempRoots();
const adoptedRun = { id: 'run-adopted' } as WorkflowRun;

async function discover(cwd: string): Promise<readonly ResolvedWorkflow[]> {
  const { workflows } = await discoverWorkflowsWithConfig(
    cwd,
    async () => ({ defaults: { loadDefaultWorkflows: false } }),
    providerRegistry
  );
  return workflows.map(entry => entry.workflow);
}

function definition(worktreeEnabled: boolean): string {
  return [
    'name: continue-plan',
    'description: Continue a plan',
    'worktree:',
    `  enabled: ${String(worktreeEnabled)}`,
    'nodes:',
    '  - id: plan',
    '    bash: echo plan',
    '',
  ].join('\n');
}

/**
 * A repository whose registered checkout and adopted branch define the same workflow with
 * opposite worktree settings: the branch's commit is the one an adoption executes.
 */
async function repoWithDivergentBranch(
  checkoutEnabled: boolean
): Promise<{ repo: string; checkoutWorkflow: ResolvedWorkflow }> {
  const repo = trackTempRoot(await mkdtemp(join(tmpdir(), 'adoption-lane-')));
  const git = (...args: string[]): void => {
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo });
  };
  const file = join(repo, '.archon', 'workflows', 'continue-plan.yaml');
  await mkdir(join(repo, '.archon', 'workflows'), { recursive: true });
  git('init', '-q', '-b', 'main');
  await writeFile(file, definition(!checkoutEnabled));
  git('checkout', '-q', '-b', 'adopted');
  git('add', '.');
  git('commit', '-q', '-m', 'adopted branch');
  git('checkout', '-q', '--orphan', 'main');
  await writeFile(file, definition(checkoutEnabled));
  git('add', '.');
  git('commit', '-q', '-m', 'checkout');
  const checkoutWorkflow = (await discover(repo)).find(w => w.name === 'continue-plan');
  if (!checkoutWorkflow) throw new Error('fixture workflow did not load');
  return { repo, checkoutWorkflow };
}

const branchLane: AdoptionLane = {
  kind: 'checkout-branch',
  taskBranch: { kind: 'existing', branch: toBranchName('adopted') },
};

describe('judgeAdoptionLaneWorkflow', () => {
  test('refuses when the adopted branch disables worktrees though the checkout enables them', async () => {
    const { repo, checkoutWorkflow } = await repoWithDivergentBranch(true);
    expect(checkoutWorkflow.worktree?.enabled).toBe(true);

    await expect(
      judgeAdoptionLaneWorkflow({ adoptedRun, lane: branchLane }, repo, checkoutWorkflow, discover)
    ).rejects.toThrow(/disables worktrees/);
  });

  test('admits when the adopted branch enables worktrees though the checkout disables them', async () => {
    const { repo, checkoutWorkflow } = await repoWithDivergentBranch(false);
    expect(checkoutWorkflow.worktree?.enabled).toBe(false);

    const judged = await judgeAdoptionLaneWorkflow(
      { adoptedRun, lane: branchLane },
      repo,
      checkoutWorkflow,
      discover
    );
    expect(judged.worktree?.enabled).toBe(true);
  });
});

describe('assertAdoptionWorktreePolicy', () => {
  const disabled = { name: 'continue-plan', worktree: { enabled: false } };
  test.each([branchLane, { kind: 'fresh-worktree' } as const])(
    'a workflow that disables worktrees refuses the %o lane',
    lane => {
      expect(() => assertAdoptionWorktreePolicy({ adoptedRun, lane }, disabled)).toThrow(
        /disables worktrees/
      );
    }
  );

  test('a folder project adopts in place whatever the setting', () => {
    expect(() =>
      assertAdoptionWorktreePolicy({ adoptedRun, lane: { kind: 'in-place' } }, disabled)
    ).not.toThrow();
  });
});
