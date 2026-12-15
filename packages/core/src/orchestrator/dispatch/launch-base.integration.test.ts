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
import { getConversationByPlatformId, getOrCreateConversation } from '../../db/conversations';
import { setPlatformPolicies } from '../../platforms/registry';
import type { StartActor } from '../../operations/run-authorization';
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
let remote: string;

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
  remote = join(root, 'remote.git');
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

/** A worker estate's platform shows worker conversations, as the web does; a thread's does not. */
function platform(estate: Estate): IPlatformAdapter {
  return {
    ...(estate === 'worker' ? { prepareBackgroundConversation: async () => async () => {} } : {}),
    capabilities: { messagePersistence: 'adapter' },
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

type Estate = 'worker' | 'thread';

async function dispatch(
  codebase: Codebase,
  workflowName: string,
  options: { supersedesRunId?: string; adoptRunId?: string } = {},
  estate: Estate = 'worker',
  actor: StartActor = { kind: 'operator' },
  chat: string = crypto.randomUUID()
): Promise<void> {
  const conversation = await getOrCreateConversation('web', chat, codebase.id);
  const { workflows } = await discoverWorkflowsWithConfig(project, loadConfig, providerRegistry);
  const definition = workflows.find(entry => entry.workflow.name === workflowName)?.workflow;
  if (!definition) throw new Error(`fixture workflow ${workflowName} did not load`);
  const detached: Promise<void>[] = [];
  await dispatchOrchestratorWorkflow(
    platform(estate),
    conversation.platform_conversation_id,
    conversation,
    codebase,
    { kind: 'start', definition, args: 'go' },
    actor,
    undefined,
    undefined,
    { ...options, onRunDetached: ({ settled }) => detached.push(settled) }
  );
  // Each test reads what the run wrote, so it waits for the run to settle.
  await Promise.all(detached);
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

for (const estate of ['worker', 'thread'] as const) {
  test(`a ${estate} supersede of a run on an item is cut from its landing branch`, async () => {
    const codebase = await projectWithItem();
    const runId = await failedRunOnItem(codebase);

    await dispatch(codebase, 'base-proof', { supersedesRunId: runId }, estate);

    expect((await settled('adopted_from_run_id', runId)).status).toBe('completed');
    expect(await reported()).toEqual({ base: 'feat/order', checkout: 'from-feat' });
    if (estate === 'worker') {
      // The worker conversation is bound to the checkout its run executed in.
      const { rows } = await getDatabase().query<{ cwd: string | null; working_path: string }>(
        `SELECT c.cwd, r.working_path FROM remote_agent_workflow_runs r
         JOIN remote_agent_conversations c ON c.id = r.conversation_id
         WHERE r.adopted_from_run_id = $1`,
        [runId]
      );
      expect(rows[0]?.cwd).toBe(rows[0]?.working_path);
      expect(rows[0]?.cwd).not.toBe(project);
    }
  }, 60_000);
}

test('a thread supersede in a conversation that holds a worktree is cut from the landing branch in its own', async () => {
  const codebase = await projectWithItem();
  const runId = await failedRunOnItem(codebase);
  const chat = crypto.randomUUID();
  // A start on no item leaves the conversation holding a worktree cut from main.
  await dispatch(codebase, 'base-proof', {}, 'thread', undefined, chat);
  expect(await reported()).toEqual({ base: 'main', checkout: 'from-base' });
  const held = (await getConversationByPlatformId('web', chat))?.isolation_env_id;
  expect(held).toBeTruthy();

  await dispatch(codebase, 'base-proof', { supersedesRunId: runId }, 'thread', undefined, chat);

  expect((await settled('adopted_from_run_id', runId)).status).toBe('completed');
  expect(await reported()).toEqual({ base: 'feat/order', checkout: 'from-feat' });
  expect((await getConversationByPlatformId('web', chat))?.isolation_env_id).not.toBe(held);
}, 60_000);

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

test("a supersede on an Archon-managed clone leaves the clone's own checkout on its branch", async () => {
  // A clone under the Archon workspaces directory is one Archon may move; the landing
  // branch is another branch, so it must only be fetched.
  project = join(process.env.ARCHON_HOME ?? '', 'workspaces', 'managed');
  git(root, ['clone', '-q', remote, project]);
  const head = (): string =>
    Bun.spawnSync(['git', '-C', project, 'rev-parse', '--abbrev-ref', 'HEAD', 'HEAD'])
      .stdout.toString()
      .trim();
  const before = head();
  const codebase = await projectWithItem();
  const runId = await failedRunOnItem(codebase);

  await dispatch(codebase, 'base-proof', { supersedesRunId: runId });

  expect((await settled('adopted_from_run_id', runId)).status).toBe('completed');
  expect(await reported()).toEqual({ base: 'feat/order', checkout: 'from-feat' });
  expect(head()).toBe(before);
  expect(await Bun.file(join(project, 'on-feat')).exists()).toBe(false);
}, 60_000);

test('the landing branch is read as the launching user: one with no token is refused', async () => {
  // Per-user GitHub mode, a host token, and a remote that answers only with a token: the
  // host login could read it, the launching user's scrub cannot.
  const env = { GITHUB_APP_ID: '1', TOKEN_ENCRYPTION_KEY: 'k', GH_TOKEN: 'synthetic-host-token' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    git(project, ['config', 'protocol.ext.allow', 'always']);
    git(project, [
      'remote',
      'set-url',
      'origin',
      `ext::sh -c test% -n% "$GH_TOKEN"% &&% exec% %S% '${remote}'`,
    ]);
    const codebase = await projectWithItem();
    const runId = await failedRunOnItem(codebase);

    await expect(
      dispatch(codebase, 'base-proof', { supersedesRunId: runId }, 'worker', {
        kind: 'user',
        userId: crypto.randomUUID(),
      })
    ).rejects.toBeInstanceOf(LandingBranchRefusedError);

    expect(await successors(runId)).toEqual([]);
    // The host login does read it: the refusal is the launching user's, not the remote's.
    const read = Bun.spawnSync(['git', '-C', project, 'ls-remote', 'origin'], { env: process.env });
    expect(read.exitCode, read.stderr.toString()).toBe(0);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  }
}, 60_000);
