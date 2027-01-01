// @archon-test-isolated
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import * as gitModule from '@archon/git';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getProjectRoot, getRunLogPathForRoot } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { IWorkflowPlatform, WorkflowDeps } from '@archon/workflows/deps';
import { executeWorkflow } from '@archon/workflows/executor';
import { discoverWorkflows } from '@archon/workflows/workflow-discovery';
import { configureIsolation } from '@archon/isolation';
import { clearPlatformPolicies, setPlatformPolicies } from '../platforms/registry';
import { SqliteAdapter, sqliteDialect } from '../db/adapters/sqlite';
// Worktree creation waits up to a second for the clock to pass before refreshing the index,
// a speedup for later `git status` calls that changes nothing this test observes.
spyOn(gitModule, 'refreshWorktreeIndex').mockResolvedValue(undefined);

const db = new SqliteAdapter(':memory:');
const connection = await import('../db/connection');
mock.module('../db/connection', () => ({
  ...connection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));
const { createWorkflowStore, createWorkflowDeps } = await import('./store-adapter');
const isolation = await import('../db/isolation-environments');
const { createCodebaseChildResolver } = await import('./child-isolation-resolver');
const track = trackTempRoots();
const originalEnv = {
  ARCHON_HOME: process.env.ARCHON_HOME,
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
};
let repo: string;
let remote: string;
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

// Each child's commit is named after what the child does with it, so what is left is read
// from Git by commit subject. The failed child pushed, so only its failure keeps it.
const CHILD = `name: child
description: one entry of the fan-out
nodes:
  - id: work
    bash: |
      if [ "$ARGUMENTS" = none ]; then exit 0; fi
      git commit -q --allow-empty -m "$ARGUMENTS"
      case "$ARGUMENTS" in
        pushed) git push -q origin HEAD ;;
        failed) git push -q origin HEAD; exit 1 ;;
      esac
`;
const PARENT = `name: parent
description: merges one child
nodes:
  - id: entries
    bash: echo '["pushed","none","merged","failed","unheld"]'
  - id: each
    workflow: child
    isolation: worktree
    depends_on: [entries]
    fan_out:
      items: $entries.output
      as: entry
      max_parallel: all
  - id: merge
    depends_on: [each]
    bash: git merge -q "$(git log --all -1 --format=%H --grep='^merged$')"
`;

beforeEach(async () => {
  registerBuiltinProviders();
  setPlatformPolicies([{ id: 'test', workspaceRetention: 'age-based' }]);
  const root = track(await realpath(await mkdtemp(join(tmpdir(), 'archon-child-release-'))));
  process.env.ARCHON_HOME = join(root, 'home');
  process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
  repo = join(root, 'repo');
  remote = join(root, 'remote.git');
  await mkdir(join(repo, '.archon', 'workflows'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(repo, '.archon/workflows/child.yaml'), CHILD);
  await writeFile(join(repo, '.archon/workflows/parent.yaml'), PARENT);
  git(repo, 'add', '.archon');
  git(repo, 'commit', '-qm', 'workflows');
  git(repo, 'init', '--bare', '-q', '-b', 'main', remote);
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main');
});
afterEach(() => {
  configureIsolation(async () => null);
  clearPlatformPolicies();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
afterAll(async () => {
  await db.close();
});

test('a completed parent leaves only the children that failed or whose work nothing else holds', async () => {
  const codebaseId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  await db.query('INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, $2, $3)', [
    codebaseId,
    'test/repo',
    repo,
  ]);
  await db.query(
    "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ($1, 'test', $1)",
    [conversationId]
  );
  const native = createWorkflowDeps(createWorkflowStore());
  const deps: WorkflowDeps = {
    ...native,
    loadConfig: async path => ({
      ...(await native.loadConfig(path)),
      defaults: { loadDefaultCommands: false, loadDefaultWorkflows: false },
    }),
  };
  const platform: IWorkflowPlatform = {
    sendMessage: async () => {},
    getPlatformType: () => 'test',
    getStreamingMode: () => 'batch',
  };
  const resolver = createCodebaseChildResolver(
    isolation.createIsolationStore(),
    {
      id: codebaseId,
      name: 'test/repo',
      default_cwd: repo,
      storage_key: null,
      repository_url: null,
      kind: 'repo',
    },
    { baseBranch: 'main', createdByPlatform: 'test', createdByUserId: undefined },
    deps
  );
  const discovered = await discoverWorkflows(repo, { loadDefaults: false });
  const parent = discovered.workflows.find(w => w.workflow.name === 'parent')?.workflow;
  if (!parent) throw new Error(JSON.stringify(discovered.errors));

  const result = await executeWorkflow(
    deps,
    platform,
    conversationId,
    repo,
    parent,
    'goal',
    { conversationId },
    { codebaseId, baseBranch: 'main', resolveChildIsolation: resolver }
  );

  expect(result.success).toBe(true);
  const subjects = (cwd: string): string[] =>
    git(cwd, 'for-each-ref', '--format=%(contents:subject)', 'refs/heads/archon').split('\n');
  expect(subjects(repo).sort()).toEqual(['failed', 'unheld']);
  const worktrees = git(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length))
    .filter(path => path !== repo)
    .map(path => ({ path, subject: git(path, 'log', '-1', '--format=%s') }));
  expect(worktrees.map(wt => wt.subject).sort()).toEqual(['failed', 'unheld']);
  expect(subjects(remote)).toContain('pushed');
  const unheld = worktrees.find(wt => wt.subject === 'unheld')!;
  // The parent's own transcript, which `workflow run` prints: the child's has a notice too.
  const project = getProjectRoot('test', 'repo');
  const notices = readFileSync(getRunLogPathForRoot(project, result.workflowRunId!), 'utf8')
    .split('\n')
    .filter(line => line.includes('"type":"notice"'));
  expect(notices.some(line => line.includes(unheld.path))).toBe(true);
});
