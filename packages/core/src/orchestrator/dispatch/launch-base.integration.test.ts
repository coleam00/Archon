// @archon-test-isolated
/**
 * A chat or API start that supersedes a run on an item is cut from the item's landing
 * branch, as a CLI start is, and an in-place one is refused. Real SQLite and real git:
 * the base is only proved by the worktree the run executes in.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectKeyForCodebase } from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { loadConfig } from '../../config/config-loader';
import { createCodebase } from '../../db/codebases';
import { closeDatabase, getDatabase, resetDatabase } from '../../db/connection';
import { getOrCreateConversation } from '../../db/conversations';
import { setPlatformPolicies } from '../../platforms/registry';
import type { Codebase, IPlatformAdapter } from '../../types';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import { dispatchOrchestratorWorkflow } from '../workflow-dispatch';

const saved = {
  home: process.env.ARCHON_HOME,
  databaseUrl: process.env.DATABASE_URL,
};
let root: string;
let project: string;
let out: string;

beforeEach(async () => {
  registerBuiltinProviders();
  setPlatformPolicies([]);
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-dispatch-landing-')));
  process.env.ARCHON_HOME = join(root, 'home');
  await mkdir(process.env.ARCHON_HOME, { recursive: true });
  await writeFile(join(process.env.ARCHON_HOME, 'config.yaml'), 'defaultAssistant: claude\n');
  delete process.env.DATABASE_URL;
  resetDatabase();
  project = join(root, 'project');
  out = join(root, 'base.out');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  // Prints the base the run reports and whether its checkout holds the landing branch's file.
  const body = `nodes:\n  - id: base\n    bash: echo "$BASE_BRANCH $([ -f on-feat ] && echo from-feat || echo from-base)" > '${out}'\n`;
  await writeFile(
    join(project, '.archon', 'workflows', 'base-proof.yaml'),
    `name: base-proof\ndescription: base proof.\n${body}`
  );
  await writeFile(
    join(project, '.archon', 'workflows', 'in-place-proof.yaml'),
    `name: in-place-proof\ndescription: in place.\nworktree:\n  enabled: false\n${body}`
  );
  // A remote with `main` and `feat/order`, which holds a file `main` does not.
  const remote = join(root, 'remote.git');
  git(root, ['init', '-q', '--bare', '--initial-branch=main', remote]);
  git(project, ['init', '-q', '--initial-branch=main']);
  git(project, ['add', '-A']);
  git(project, ['commit', '-q', '-m', 'base']);
  git(project, ['remote', 'add', 'origin', remote]);
  git(project, ['push', '-q', 'origin', 'main']);
  git(project, ['checkout', '-q', '-b', 'feat/order']);
  await writeFile(join(project, 'on-feat'), '');
  git(project, ['add', 'on-feat']);
  git(project, ['commit', '-q', '-m', 'feat']);
  git(project, ['push', '-q', 'origin', 'feat/order']);
  git(project, ['checkout', '-q', 'main']);
});

afterEach(async () => {
  await closeDatabase();
  for (const [key, value] of [
    ['ARCHON_HOME', saved.home],
    ['DATABASE_URL', saved.databaseUrl],
  ] as const) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  await removeTempTree(root);
});

function git(cwd: string, args: string[]): void {
  const done = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
  });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
}

function webPlatform(): IPlatformAdapter {
  return {
    capabilities: { messagePersistence: 'adapter', defaultWorkflowDispatch: 'background' },
    sendMessage: mock(async () => {}),
    ensureThread: async id => id,
    getStreamingMode: () => 'batch',
    getPlatformType: () => 'web',
    start: async () => {},
    stop: () => {},
  };
}

/** A registered project, an item landing on `feat/order`, and a failed run on that item. */
async function supersededRunOnItem(): Promise<{ codebase: Codebase; runId: string }> {
  const codebase = await createCodebase({
    name: 'project',
    default_cwd: project,
    default_branch: 'main',
  });
  const { store } = createWorkflowDeps();
  await store.recordItemLanding({
    projectKey: projectKeyForCodebase(codebase, codebase.default_cwd),
    key: 'WO-1',
    branch: 'feat/order',
    fromRun: null,
  });
  const run = await store.createWorkflowRun({
    workflow_name: 'base-proof',
    codebase_id: codebase.id,
    user_message: 'go',
    item_key: 'WO-1',
  });
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET status = 'failed' WHERE id = $1",
    [run.id]
  );
  return { codebase, runId: run.id };
}

async function supersede(codebase: Codebase, runId: string, workflowName: string): Promise<void> {
  const conversation = await getOrCreateConversation('web', crypto.randomUUID(), codebase.id);
  const { workflows } = await discoverWorkflowsWithConfig(project, loadConfig, providerRegistry);
  const definition = workflows.find(entry => entry.workflow.name === workflowName)?.workflow;
  if (!definition) throw new Error(`fixture workflow ${workflowName} did not load`);
  await dispatchOrchestratorWorkflow(
    webPlatform(),
    conversation.platform_conversation_id,
    conversation,
    codebase,
    { kind: 'start', definition, args: 'go' },
    { kind: 'operator' },
    undefined,
    undefined,
    { supersedesRunId: runId }
  );
}

async function settledSuccessor(runId: string): Promise<string> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const { rows } = await getDatabase().query<{ status: string }>(
      'SELECT status FROM remote_agent_workflow_runs WHERE adopted_from_run_id = $1',
      [runId]
    );
    const status = rows[0]?.status;
    if (status === 'completed' || status === 'failed' || status === 'cancelled') return status;
    await Bun.sleep(25);
  }
  throw new Error(`the run superseding ${runId} never settled`);
}

test('a dispatched supersede of a run on an item is cut from its landing branch', async () => {
  const { codebase, runId } = await supersededRunOnItem();

  await supersede(codebase, runId, 'base-proof');

  expect(await settledSuccessor(runId)).toBe('completed');
  expect((await readFile(out, 'utf8')).trim()).toBe('feat/order from-feat');
}, 60_000);

test('a dispatched supersede that would work in place on an item with a landing branch is refused', async () => {
  const { codebase, runId } = await supersededRunOnItem();

  await expect(supersede(codebase, runId, 'in-place-proof')).rejects.toThrow('would work in place');

  const { rows } = await getDatabase().query<{ id: string }>(
    'SELECT id FROM remote_agent_workflow_runs WHERE adopted_from_run_id = $1',
    [runId]
  );
  expect(rows).toEqual([]);
  await expect(readFile(out, 'utf8')).rejects.toThrow();
}, 60_000);
