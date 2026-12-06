// @archon-test-isolated
/**
 * An API start that supersedes or adopts a run on an item takes the item's landing branch,
 * as a CLI start does, and one that cannot land is refused. Real SQLite and real git:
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
import { LandingBranchRefusedError } from '../../workflows/item-landing';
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

function platform(dispatch: 'background' | 'foreground'): IPlatformAdapter {
  return {
    capabilities: { messagePersistence: 'adapter', defaultWorkflowDispatch: dispatch },
    sendMessage: mock(async () => {}),
    ensureThread: async id => id,
    getStreamingMode: () => 'batch',
    getPlatformType: () => 'web',
    start: async () => {},
    stop: () => {},
  };
}

/** A registered project with item WO-1 landing on `branch`. */
async function projectWithItem(branch = 'feat/order'): Promise<Codebase> {
  const codebase = await createCodebase({
    name: 'project',
    default_cwd: project,
    default_branch: 'main',
  });
  await createWorkflowDeps().store.recordItemLanding({
    projectKey: projectKeyForCodebase(codebase, codebase.default_cwd),
    key: 'WO-1',
    branch,
    fromRun: null,
  });
  return codebase;
}

/** A failed run on WO-1, with no checkout: something to supersede. */
async function failedRunOnItem(codebase: Codebase): Promise<string> {
  const run = await createWorkflowDeps().store.createWorkflowRun({
    workflow_name: 'base-proof',
    codebase_id: codebase.id,
    user_message: 'go',
    item_key: 'WO-1',
  });
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET status = 'failed' WHERE id = $1",
    [run.id]
  );
  return run.id;
}

async function dispatch(
  codebase: Codebase,
  workflowName: string,
  options: { supersedesRunId?: string; adoptRunId?: string } = {},
  mode: 'background' | 'foreground' = 'background'
): Promise<void> {
  const conversation = await getOrCreateConversation('web', crypto.randomUUID(), codebase.id);
  const { workflows } = await discoverWorkflowsWithConfig(project, loadConfig, providerRegistry);
  const definition = workflows.find(entry => entry.workflow.name === workflowName)?.workflow;
  if (!definition) throw new Error(`fixture workflow ${workflowName} did not load`);
  await dispatchOrchestratorWorkflow(
    platform(mode),
    conversation.platform_conversation_id,
    conversation,
    codebase,
    { kind: 'start', definition, args: 'go' },
    { kind: 'operator' },
    undefined,
    undefined,
    options
  );
}

async function successors(runId: string): Promise<{ id: string; status: string }[]> {
  const { rows } = await getDatabase().query<{ id: string; status: string }>(
    'SELECT id, status FROM remote_agent_workflow_runs WHERE adopted_from_run_id = $1',
    [runId]
  );
  return [...rows];
}

/** The status of the one run `where` selects, once it has ended. */
async function settled(where: string, value: string): Promise<{ id: string; status: string }> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const { rows } = await getDatabase().query<{ id: string; status: string }>(
      `SELECT id, status FROM remote_agent_workflow_runs WHERE ${where} = $1`,
      [value]
    );
    const run = rows[0];
    if (run && ['completed', 'failed', 'cancelled'].includes(run.status)) return run;
    await Bun.sleep(25);
  }
  throw new Error(`no run with ${where} = ${value} settled`);
}

/** `$BASE_BRANCH` as the run reported it, and which branch its checkout holds. */
async function reported(): Promise<{ base: string; checkout: string }> {
  const [base = '', checkout = ''] = (await readFile(out, 'utf8')).trim().split(' ');
  return { base, checkout };
}

for (const mode of ['background', 'foreground'] as const) {
  test(`a ${mode} supersede of a run on an item is cut from its landing branch`, async () => {
    const codebase = await projectWithItem();
    const runId = await failedRunOnItem(codebase);

    await dispatch(codebase, 'base-proof', { supersedesRunId: runId }, mode);

    expect((await settled('adopted_from_run_id', runId)).status).toBe('completed');
    expect(await reported()).toEqual({ base: 'feat/order', checkout: 'from-feat' });
  }, 60_000);
}

test('an adoption keeps the adopted worktree and proposes against the landing branch', async () => {
  const codebase = await projectWithItem();
  // A run on no item, cut from main, whose worktree survives; then put on the item.
  await dispatch(codebase, 'base-proof');
  const first = await settled('workflow_name', 'base-proof');
  expect(first.status).toBe('completed');
  expect(await reported()).toEqual({ base: 'main', checkout: 'from-base' });
  await getDatabase().query(
    `UPDATE remote_agent_workflow_runs SET item_id = (SELECT id FROM remote_agent_items WHERE key = 'WO-1') WHERE id = $1`,
    [first.id]
  );

  await dispatch(codebase, 'base-proof', { adoptRunId: first.id });

  expect((await settled('adopted_from_run_id', first.id)).status).toBe('completed');
  expect(await reported()).toEqual({ base: 'feat/order', checkout: 'from-base' });
}, 60_000);

test('a supersede whose landing branch is missing on the remote is refused before it starts', async () => {
  const codebase = await projectWithItem('feat/missing');
  const runId = await failedRunOnItem(codebase);

  await expect(dispatch(codebase, 'base-proof', { supersedesRunId: runId })).rejects.toBeInstanceOf(
    LandingBranchRefusedError
  );

  expect(await successors(runId)).toEqual([]);
  await expect(readFile(out, 'utf8')).rejects.toThrow();
}, 60_000);

test('a supersede on an item with a landing branch that would work in place is refused', async () => {
  const codebase = await projectWithItem();
  const runId = await failedRunOnItem(codebase);

  await expect(
    dispatch(codebase, 'in-place-proof', { supersedesRunId: runId })
  ).rejects.toBeInstanceOf(LandingBranchRefusedError);

  expect(await successors(runId)).toEqual([]);
  await expect(readFile(out, 'utf8')).rejects.toThrow();
}, 60_000);

test('an in-place start on no item runs in the project checkout on the normal base', async () => {
  const codebase = await projectWithItem();

  await dispatch(codebase, 'in-place-proof');

  expect((await settled('workflow_name', 'in-place-proof')).status).toBe('completed');
  expect(await reported()).toEqual({ base: 'main', checkout: 'from-base' });
}, 60_000);
