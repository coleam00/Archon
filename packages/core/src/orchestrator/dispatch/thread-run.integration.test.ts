// @archon-test-isolated
/**
 * A run started from a chat thread settles detached, in the thread's conversation and
 * checkout. Real SQLite and the real engine, and every message typed in the thread goes
 * through `handleMessage` under the thread's lock, as a chat host delivers it: the thread is
 * free while the run works or waits, the run's questions reach the thread, an answer or a
 * cancel typed there acts on the run, and a start on its held checkout waits for it.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { createCodebase } from '../../db/codebases';
import { closeDatabase, getDatabase, resetDatabase } from '../../db/connection';
import { getOrCreateConversation } from '../../db/conversations';
import { findOrCreateUserByPlatformIdentity } from '../../db/users';
import { setPlatformPolicies } from '../../platforms/registry';
import type { IPlatformAdapter, MessageMetadata } from '../../types';
import { ConversationLockManager } from '../../utils/conversation-lock';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import { handleMessage } from '../orchestrator-agent';

// Both run in the project checkout, so the second waits while the first holds it.
const GATED = `name: gated
description: pauses at a gate and an attention wait
worktree:
  enabled: false
nodes:
  - id: before
    bash: echo before
  - id: review
    depends_on: [before]
    approval:
      message: Approve the plan?
  - id: ask
    depends_on: [review]
    wait:
      attention: Anything else?
  - id: after
    depends_on: [ask]
    bash: echo after >> after-count
`;
const NEXT = `name: next
description: runs once the checkout is free
worktree:
  enabled: false
nodes:
  - id: mark
    bash: echo next-result-7f3a >> next-count && echo next-result-7f3a
`;
const SLOW = `name: slow
description: works long enough to be cancelled
worktree:
  enabled: false
nodes:
  - id: work
    bash: sleep 2
`;

const THREAD = 'C1:1700000000.000100';
const saved = {
  home: process.env.ARCHON_HOME,
  databaseUrl: process.env.DATABASE_URL,
  publicUrl: process.env.ARCHON_PUBLIC_URL,
};
let root: string;
let project: string;

beforeEach(async () => {
  registerBuiltinProviders();
  setPlatformPolicies([]);
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-thread-run-')));
  process.env.ARCHON_HOME = join(root, 'home');
  // The notices and the result card read the console URL; the tests pin it.
  process.env.ARCHON_PUBLIC_URL = 'https://archon.example.test';
  await mkdir(process.env.ARCHON_HOME, { recursive: true });
  await writeFile(join(process.env.ARCHON_HOME, 'config.yaml'), 'defaultAssistant: claude\n');
  delete process.env.DATABASE_URL;
  resetDatabase();
  project = join(root, 'project');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  for (const [name, body] of [
    ['gated', GATED],
    ['next', NEXT],
    ['slow', SLOW],
  ])
    await writeFile(join(project, '.archon', 'workflows', `${name}.yaml`), body);
});

afterEach(async () => {
  await closeDatabase();
  for (const [key, value] of [
    ['ARCHON_HOME', saved.home],
    ['DATABASE_URL', saved.databaseUrl],
    ['ARCHON_PUBLIC_URL', saved.publicUrl],
  ] as const) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  await removeTempTree(root);
});

interface Sent {
  to: string;
  text: string;
  metadata?: MessageMetadata;
}

/** A chat plugin's thread: it shows no worker conversations. */
function threadPlatform(sent: Sent[]): IPlatformAdapter {
  return {
    capabilities: { messagePersistence: 'core' },
    sendMessage: mock(async (to: string, text: string, metadata?: MessageMetadata) => {
      sent.push({ to, text, ...(metadata ? { metadata } : {}) });
    }),
    ensureThread: async id => id,
    getStreamingMode: () => 'batch',
    getPlatformType: () => 'slack',
    start: async () => {},
    stop: () => {},
  };
}

interface Thread {
  sent: Sent[];
  /** Type `text` in the thread, as `userId` when given; resolves once it was handled. */
  type: (text: string, userId?: string) => Promise<void>;
  /** Every run the thread's messages started or continued, settled. */
  settled: () => Promise<void>;
  userId: string;
}

async function openThread(): Promise<Thread> {
  const codebase = await createCodebase({ name: 'project', default_cwd: project });
  await getOrCreateConversation('slack', THREAD, codebase.id);
  const { id: userId } = await findOrCreateUserByPlatformIdentity('slack', 'U1');
  const sent: Sent[] = [];
  const platform = threadPlatform(sent);
  const locks = new ConversationLockManager();
  const detached: Promise<void>[] = [];
  const type = (text: string, as = userId): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      locks
        .acquireLock(THREAD, async () => {
          await handleMessage(platform, THREAD, text, {
            actor: { kind: 'user', userId: as },
            // As the chat host passes them: a thread's runs share the thread's checkout.
            isolationHints: { workflowType: 'thread', workflowId: THREAD },
            onRunDetached: ({ settled }) => detached.push(settled),
          });
          resolve();
        })
        .catch(reject);
    });
  // Each test ends only after its runs settled, so none outlives its database.
  return { sent, type, settled: async () => void (await Promise.all(detached)), userId };
}

async function runOf(name: string): Promise<{ id: string; user_id: string | null }> {
  const { rows } = await getDatabase().query<{ id: string; user_id: string | null }>(
    'SELECT id, user_id FROM remote_agent_workflow_runs WHERE workflow_name = $1',
    [name]
  );
  const run = rows[0];
  if (!run) throw new Error(`no run of ${name}`);
  return run;
}

async function waitFor(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const status = (runId: string): Promise<string | null> =>
  createWorkflowDeps().store.getWorkflowRunStatus(runId);

/** The first message sent to the thread that contains `text`. */
function inThread(thread: Thread, text: string): Sent | undefined {
  return thread.sent.find(message => message.to === THREAD && message.text.includes(text));
}

/** The message sent to the thread that contains `text`, once it is sent. */
async function postedInThread(thread: Thread, text: string): Promise<Sent> {
  await waitFor(() => inThread(thread, text) !== undefined, `"${text}" in the thread`);
  const message = inThread(thread, text);
  if (!message) throw new Error(`no message with "${text}"`);
  return message;
}

async function paused(runId: string, node: 'review' | 'ask'): Promise<void> {
  await waitFor(async () => {
    const run = await createWorkflowDeps().store.getWorkflowRun(runId);
    const at = node === 'review' ? run?.metadata.approval : run?.metadata.wait;
    return run?.status === 'paused' && (at as { nodeId?: string } | undefined)?.nodeId === node;
  }, `run ${runId} to pause at ${node}`);
}

test("a thread run's questions reach the thread and answers typed there continue it", async () => {
  const thread = await openThread();
  await thread.type('/workflow run gated');
  const run = await runOf('gated');
  // The start returned while the run works: the notice names it and links it, and the run
  // records who started it.
  expect(inThread(thread, `run \`${run.id}\``)?.text).toContain(
    `https://archon.example.test/console/r/${run.id}`
  );
  expect(run.user_id).toBe(thread.userId);

  await paused(run.id, 'review');
  expect((await postedInThread(thread, 'Approve the plan?')).text).toContain(run.id.slice(0, 8));
  await thread.type(`/workflow approve ${run.id} looks good`);
  await paused(run.id, 'ask');
  expect((await postedInThread(thread, 'Anything else?')).text).toContain(run.id.slice(0, 8));
  await thread.type(`/workflow approve ${run.id} nothing else`);
  await thread.settled();

  expect(await status(run.id)).toBe('completed');
  expect(await readFile(join(project, 'after-count'), 'utf8')).toBe('after\n');
  const result = thread.sent.find(message => message.metadata?.category === 'workflow_result');
  expect(result).toMatchObject({
    to: THREAD,
    metadata: { workflowResult: { workflowName: 'gated', runId: run.id } },
  });
}, 60_000);

test('a start on the checkout a paused run holds waits, says how to answer it, and runs once it is answered', async () => {
  const thread = await openThread();
  await thread.type('/workflow run gated');
  const holder = (await runOf('gated')).id;
  await paused(holder, 'review');

  await thread.type('/workflow run next');
  const waiting = (await runOf('next')).id;
  const notice = (await postedInThread(thread, 'Waiting for this checkout')).text;
  expect(notice).toContain(`held by run ${holder} of workflow 'gated'`);
  expect(notice).toContain(`/workflow approve ${holder.slice(0, 8)}`);
  expect(await status(waiting)).toBe('pending');

  await thread.type(`/workflow approve ${holder} go ahead`);
  await paused(holder, 'ask');
  // Still held: the holder is paused again, at its attention wait.
  expect(await status(waiting)).toBe('pending');
  await thread.type(`/workflow approve ${holder} done`);
  await waitFor(async () => (await status(waiting)) === 'completed', 'the waiting start');
  await thread.settled();

  expect(await status(holder)).toBe('completed');
  expect(await readFile(join(project, 'next-count'), 'utf8')).toBe('next-result-7f3a\n');
  // The run's own result, a bash node's output, reaches the thread on its card.
  const result = thread.sent.find(
    message =>
      message.metadata?.category === 'workflow_result' &&
      message.metadata.workflowResult?.runId === waiting
  );
  expect(result?.text).toContain('next-result-7f3a');
}, 60_000);

test('a waiting start and a working run are each cancelled by a cancel typed in the thread', async () => {
  const thread = await openThread();
  await thread.type('/workflow run gated');
  const holder = (await runOf('gated')).id;
  await paused(holder, 'review');
  await thread.type('/workflow run next');
  const waiting = (await runOf('next')).id;
  await postedInThread(thread, 'Waiting for this checkout');

  // Only the member who started it, or an admin, may cancel it.
  const { id: member } = await findOrCreateUserByPlatformIdentity('slack', 'U2');
  await thread.type(`/workflow cancel ${waiting}`, member);
  expect(await status(waiting)).toBe('pending');
  await thread.type(`/workflow cancel ${waiting}`);
  expect(await status(waiting)).toBe('cancelled');
  await thread.type(`/workflow abandon ${holder}`);

  await thread.type('/workflow run slow');
  const slow = (await runOf('slow')).id;
  await waitFor(async () => (await status(slow)) === 'running', 'the slow run to start');
  await thread.type(`/workflow cancel ${slow}`);
  await thread.settled();

  expect(await status(slow)).toBe('cancelled');
  await expect(readFile(join(project, 'next-count'), 'utf8')).rejects.toThrow();
  // A cancel is the end the operator chose, not a failure.
  const cards = thread.sent.filter(message => message.metadata?.category === 'workflow_result');
  for (const runId of [waiting, slow])
    expect(
      cards
        .filter(card => card.metadata?.workflowResult?.runId === runId)
        .map(card => card.text.split('\n')[0])
    ).toEqual([expect.stringContaining('was cancelled')]);
}, 60_000);

test("a start that arrives while the thread's new worktree is still being set up waits for that setup, then for its holder", async () => {
  for (const args of [
    ['init', '-q', '--initial-branch=main'],
    ['add', '-A'],
    ['commit', '-q', '-m', 'base'],
  ]) {
    const git = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: project,
    });
    expect(git.exitCode, git.stderr.toString()).toBe(0);
  }
  // Both use the thread's worktree, which the first start creates with a slow setup step.
  const setupStarted = join(root, 'setup-started');
  await writeFile(
    join(project, '.archon', 'config.yaml'),
    `worktree:\n  postCreate:\n    - touch ${setupStarted} && sleep 0.5\n`
  );
  for (const [name, body] of [
    ['gated-wt', GATED.replace('name: gated', 'name: gated-wt')],
    ['next-wt', NEXT.replace('name: next', 'name: next-wt')],
  ])
    await writeFile(
      join(project, '.archon', 'workflows', `${name}.yaml`),
      body.replace('worktree:\n  enabled: false\n', '')
    );

  const thread = await openThread();
  await thread.type('/workflow run gated-wt');
  const holder = (await runOf('gated-wt')).id;
  await waitFor(() => existsSync(setupStarted), 'the worktree setup to start');
  await thread.type('/workflow run next-wt');
  const waiting = (await runOf('next-wt')).id;

  await paused(holder, 'review');
  await postedInThread(thread, 'Waiting for this checkout');
  expect(await status(waiting)).toBe('pending');
  await thread.type(`/workflow approve ${holder} go`);
  await paused(holder, 'ask');
  await thread.type(`/workflow approve ${holder} done`);
  await waitFor(async () => (await status(waiting)) === 'completed', 'the waiting start');
  await thread.settled();
  expect(await status(holder)).toBe('completed');
}, 60_000);
