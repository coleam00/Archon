// @archon-test-isolated
/**
 * A run started from a chat thread settles detached, in the thread's conversation and
 * checkout. Real SQLite and the real engine: the thread is free while the run works or waits,
 * an answer typed in the thread continues it, and a start on its held checkout waits for it.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { loadConfig } from '../../config/config-loader';
import { createCodebase } from '../../db/codebases';
import { closeDatabase, getDatabase, resetDatabase } from '../../db/connection';
import { getOrCreateConversation } from '../../db/conversations';
import { setPlatformPolicies } from '../../platforms/registry';
import type { Codebase, Conversation, IPlatformAdapter } from '../../types';
import { createSqlWorkflowOperations } from '../../workflows/sql-host';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import { continueResolvedGateRun, dispatchOrchestratorWorkflow } from '../workflow-dispatch';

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
    bash: echo next >> next-count
`;

const operator = { kind: 'operator' } as const;
const originalHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
let root: string;
let project: string;

beforeEach(async () => {
  registerBuiltinProviders();
  setPlatformPolicies([]);
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-thread-run-')));
  process.env.ARCHON_HOME = join(root, 'home');
  await mkdir(process.env.ARCHON_HOME, { recursive: true });
  await writeFile(join(process.env.ARCHON_HOME, 'config.yaml'), 'defaultAssistant: claude\n');
  delete process.env.DATABASE_URL;
  resetDatabase();
  project = join(root, 'project');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  await writeFile(join(project, '.archon', 'workflows', 'gated.yaml'), GATED);
  await writeFile(join(project, '.archon', 'workflows', 'next.yaml'), NEXT);
});

afterEach(async () => {
  await closeDatabase();
  if (originalHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await removeTempTree(root);
});

/** A chat plugin's thread: it shows no worker conversations. */
function threadPlatform(): IPlatformAdapter & { sendMessage: ReturnType<typeof mock> } {
  return {
    capabilities: { messagePersistence: 'core' },
    sendMessage: mock(async () => {}),
    ensureThread: async id => id,
    getStreamingMode: () => 'batch',
    getPlatformType: () => 'slack',
    start: async () => {},
    stop: () => {},
  };
}

interface Thread {
  platform: ReturnType<typeof threadPlatform>;
  conversation: Conversation;
  codebase: Codebase;
  detached: Promise<void>[];
}

async function openThread(): Promise<Thread> {
  const codebase = await createCodebase({ name: 'project', default_cwd: project });
  const conversation = await getOrCreateConversation('slack', 'C1:1700000000.000100', codebase.id);
  return { platform: threadPlatform(), conversation, codebase, detached: [] };
}

async function start(thread: Thread, name: string): Promise<void> {
  const { workflows } = await discoverWorkflowsWithConfig(project, loadConfig, providerRegistry);
  const definition = workflows.find(entry => entry.workflow.name === name)?.workflow;
  if (!definition) throw new Error(`fixture workflow ${name} did not load`);
  await dispatchOrchestratorWorkflow(
    thread.platform,
    thread.conversation.platform_conversation_id,
    thread.conversation,
    thread.codebase,
    { kind: 'start', definition, args: 'go' },
    operator,
    undefined,
    undefined,
    { onRunDetached: settled => thread.detached.push(settled) }
  );
}

/** Answer the run's pause as the chat agent does, then continue it from the thread. */
async function answer(thread: Thread, runId: string, text: string): Promise<void> {
  await createSqlWorkflowOperations().approveWorkflow(runId, text, operator, { via: 'chat' });
  const run = await createWorkflowDeps().store.getWorkflowRun(runId);
  if (!run) throw new Error('run disappeared');
  await continueResolvedGateRun(
    thread.platform,
    thread.conversation.platform_conversation_id,
    thread.conversation,
    thread.codebase,
    run,
    'approve',
    operator,
    undefined,
    settled => thread.detached.push(settled)
  );
}

async function runOf(name: string): Promise<string> {
  const { rows } = await getDatabase().query<{ id: string }>(
    'SELECT id FROM remote_agent_workflow_runs WHERE workflow_name = $1',
    [name]
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`no run of ${name}`);
  return id;
}

async function waitFor(check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const status = (runId: string): Promise<string | null> =>
  createWorkflowDeps().store.getWorkflowRunStatus(runId);

function sent(thread: Thread): string[] {
  return thread.platform.sendMessage.mock.calls.map(call => String(call[1]));
}

test('a thread run pauses and continues after each answer typed in the thread', async () => {
  const thread = await openThread();
  await start(thread, 'gated');
  const runId = await runOf('gated');
  // The start returned while the run works: the notice names it.
  expect(sent(thread)[0]).toContain(`run \`${runId}\``);

  await waitFor(async () => (await status(runId)) === 'paused', 'the gate');
  await answer(thread, runId, 'looks good');
  await waitFor(
    async () =>
      (await createWorkflowDeps().store.getWorkflowRun(runId))?.metadata.wait !== undefined &&
      (await status(runId)) === 'paused',
    'the attention wait'
  );
  await answer(thread, runId, 'nothing else');
  await Promise.all(thread.detached);

  expect(await status(runId)).toBe('completed');
  expect(await readFile(join(project, 'after-count'), 'utf8')).toBe('after\n');
  expect(sent(thread).at(-1)).toBe(`✅ **gated** completed, run \`${runId}\`.`);
}, 60_000);

test('a start on the checkout a paused run holds waits, says how to answer it, and runs once it is answered', async () => {
  const thread = await openThread();
  await start(thread, 'gated');
  const holder = await runOf('gated');
  await waitFor(async () => (await status(holder)) === 'paused', 'the gate');

  await start(thread, 'next');
  const waiting = await runOf('next');
  await waitFor(
    async () => sent(thread).some(text => text.startsWith('⏳ Waiting for this checkout')),
    'the wait notice'
  );
  const notice = sent(thread).find(text => text.startsWith('⏳ Waiting for this checkout'));
  expect(notice).toContain(`held by run ${holder} of workflow 'gated'`);
  expect(notice).toContain(`/workflow approve ${holder.slice(0, 8)}`);
  expect(await status(waiting)).toBe('pending');

  await answer(thread, holder, 'go ahead');
  await waitFor(async () => (await status(holder)) === 'paused', 'the attention wait');
  // Still held: the holder is paused again, at its attention wait.
  expect(await status(waiting)).toBe('pending');
  await answer(thread, holder, 'done');
  await Promise.all(thread.detached);

  expect(await status(holder)).toBe('completed');
  expect(await status(waiting)).toBe('completed');
  expect(await readFile(join(project, 'next-count'), 'utf8')).toBe('next\n');
}, 60_000);
