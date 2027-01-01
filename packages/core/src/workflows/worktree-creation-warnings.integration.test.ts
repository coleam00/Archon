// @archon-test-isolated
/** A worktree that stays locked after its creation is reported by the run started in it. */
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as gitModule from '@archon/git';
import { configureIsolation } from '@archon/isolation';
import { getLogLevel, setLogLevel } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import { prepareWorkflowSource, preparedWorkflowSourceRecord } from '@archon/workflows/run-source';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { SqliteAdapter, sqliteDialect } from '../db/adapters/sqlite';
import { clearPlatformPolicies, setPlatformPolicies } from '../platforms/registry';
import type { IPlatformAdapter } from '../types';

// Worktree creation waits up to a second for the clock to pass before refreshing the index,
// a speedup for later `git status` calls that changes nothing this test observes.
spyOn(gitModule, 'refreshWorktreeIndex').mockResolvedValue(undefined);
// The unlock that ends a worktree's setup fails for good, so git's real lock stays.
spyOn(gitModule, 'unlockWorktree').mockRejectedValue(new Error('fatal: cannot unlock'));

const db = new SqliteAdapter(':memory:');
const realConnection = await import('../db/connection');
mock.module('../db/connection', () => ({
  ...realConnection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));
const { createSqlWorkflowHost } = await import('./sql-host');
const { createWorkflowDeps } = await import('./store-adapter');
const { startAdmittedResourceStart } = await import('./resource-start-host');
const { admitResourceStart } = await import('../db/resource-starts');
const { createCodebase } = await import('../db/codebases');
const { getOrCreateConversation } = await import('../db/conversations');
const { loadConfig } = await import('../config/config-loader');

const track = trackTempRoots();
const originalEnv = {
  ARCHON_HOME: process.env.ARCHON_HOME,
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
};
const originalLevel = getLogLevel();
let repo: string;

function git(...args: string[]): void {
  execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
}

beforeEach(async () => {
  // The failed unlock is logged as an error; it is expected here.
  setLogLevel('silent');
  registerBuiltinProviders();
  // The run's end would otherwise try to remove the locked worktrees and wait on git.
  setPlatformPolicies([{ id: 'test', workspaceRetention: 'retain' }]);
  const root = track(await realpath(await mkdtemp(join(tmpdir(), 'archon-creation-warn-'))));
  process.env.ARCHON_HOME = join(root, 'home');
  process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
  await mkdir(process.env.ARCHON_HOME);
  await writeFile(join(process.env.ARCHON_HOME, 'config.yaml'), 'defaultAssistant: claude\n');
  repo = join(root, 'repo');
  await mkdir(join(repo, '.archon', 'workflows'), { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('remote', 'add', 'origin', repo);
  await writeFile(
    join(repo, '.archon/workflows/child.yaml'),
    'name: child\ndescription: child\nnodes:\n  - id: work\n    bash: echo child\n'
  );
  await writeFile(
    join(repo, '.archon/workflows/parent.yaml'),
    'name: parent\ndescription: isolates its child\nnodes:\n  - id: sub\n    workflow: child\n    isolation: worktree\n'
  );
  git('add', '.archon');
  git('commit', '-qm', 'workflows');
});

afterEach(() => {
  setLogLevel(originalLevel);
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

test('a start and its isolated child each report the worktree left locked', async () => {
  const codebase = await createCodebase({
    name: 'warned',
    default_cwd: repo,
    default_branch: 'main',
  });
  const conversation = await getOrCreateConversation('test', 'warned', codebase.id);
  const deps = createWorkflowDeps();
  const sent: string[] = [];
  const platform: IPlatformAdapter = {
    capabilities: { messagePersistence: 'core' },
    sendMessage: async (_conversation, text) => {
      sent.push(text);
    },
    ensureThread: async id => id,
    getStreamingMode: () => 'batch',
    getPlatformType: () => 'test',
    start: async () => undefined,
    stop: () => undefined,
  };
  const source = await prepareWorkflowSource(deps, { sourceRoot: repo });
  const discovery = await discoverWorkflowsWithConfig(repo, loadConfig, source.roots);
  if (!discovery.workflows.some(entry => entry.workflow.name === 'parent'))
    throw new Error(JSON.stringify(discovery.errors));
  const admitted = await admitResourceStart({
    resource: 'warned',
    capacity: 1,
    hostId: 'warned-host',
    overlap: 'queue',
    launch: {
      version: 2,
      run: {
        id: source.runId,
        workflow_name: 'parent',
        origin: { conversationId: conversation.id },
        codebase_id: codebase.id,
        user_message: '',
        metadata: { workflow_source: preparedWorkflowSourceRecord(source, {}) },
      },
      execution: {
        cwd: repo,
        conversationId: conversation.id,
        isolation: { kind: 'worktree' },
      },
    },
  });
  if (admitted.status !== 'admitted') throw new Error('Not admitted');
  const result = await startAdmittedResourceStart({
    requestId: admitted.requestId,
    hostId: 'warned-host',
    host: { ...createSqlWorkflowHost(deps), engine: new InProcessWorkflowEngine(deps) },
    createDelivery: async (run, conversationId) => ({ platform, conversationId, run }),
  });
  expect(result.success).toBe(true);

  const parent = await deps.store.getWorkflowRun(source.runId);
  const [child] = await deps.store.findChildRuns(source.runId);
  if (!parent || !child) throw new Error('expected a parent and a child run');
  expect(child.working_path).not.toBe(parent.working_path);

  const reported = async (run: WorkflowRun): Promise<void> => {
    expect(run.status).toBe('completed');
    const worktree = gitModule.toWorktreePath(run.working_path ?? '');
    expect(await gitModule.readWorktreeLock(worktree)).not.toBeNull();
    const command = gitModule.unlockWorktreeCommand(worktree);

    const rows = (await deps.store.listWorkflowEvents(run.id)).filter(
      event => event.event_type === 'workflow_notice'
    );
    // The full text or, for a temp root too long for a notice, the one naming the transcript.
    expect(rows.map(row => row.data)).toEqual([
      {
        text: expect.stringMatching(/still locked|archon workflow logs/),
        node: null,
        labels: { kind: 'worktree_creation_warning' },
      },
    ]);
    const startup = sent.filter(text => text.includes(`\`${run.workflow_name}\``));
    expect(startup).toHaveLength(1);
    expect(startup[0]).toContain(command);
    const transcript = await readFile(
      join(run.output_root ?? '', 'logs', `${run.id}.jsonl`),
      'utf8'
    );
    const notices = transcript
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { type: string; content?: string })
      .filter(row => row.type === 'notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.content).toContain(command);
  };
  await reported(parent);
  await reported(child);
});
