/**
 * A chat thread on real SQLite and the real engine, for the thread-run integration tests:
 * every message typed in the thread goes through `handleMessage` under the thread's lock, as
 * a chat host delivers it.
 */
import { afterEach, beforeEach, mock } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { createCodebase } from '../db/codebases';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import { getOrCreateConversation } from '../db/conversations';
import { findOrCreateUserByPlatformIdentity } from '../db/users';
import { handleMessage } from '../orchestrator/orchestrator-agent';
import { setPlatformPolicies } from '../platforms/registry';
import { probeRunOwner } from '../services/run-live-owner';
import type { IPlatformAdapter, MessageMetadata } from '../types';
import { ConversationLockManager } from '../utils/conversation-lock';
import { createWorkflowDeps, createWorkflowStore } from '../workflows/store-adapter';
import { operatorAttentionQueue } from '../operations/attention-queue';
import { createSqlWorkflowOperations, createWorkflowHostStore } from '../workflows/sql-host';
import { operatorDepsWith } from './operator-deps';

// Both run in the project checkout, so the second waits while the first holds it.
export const GATED = `name: gated
description: pauses at two attention waits
worktree:
  enabled: false
nodes:
  - id: before
    bash: echo before
  - id: review
    depends_on: [before]
    wait:
      attention: Approve the plan?
      form: approval
  - id: ask
    depends_on: [review]
    wait:
      attention: Anything else?
  - id: after
    depends_on: [ask]
    bash: echo after >> after-count
`;
export const NEXT = `name: next
description: runs once the checkout is free
worktree:
  enabled: false
nodes:
  - id: mark
    bash: echo next-result-7f3a >> next-count && echo next-result-7f3a
`;
export const SLOW = `name: slow
description: works long enough to be cancelled
worktree:
  enabled: false
nodes:
  - id: work
    bash: sleep 2
`;

export const THREAD = 'C1:1700000000.000100';
const saved = {
  home: process.env.ARCHON_HOME,
  databaseUrl: process.env.DATABASE_URL,
  publicUrl: process.env.ARCHON_PUBLIC_URL,
};
let root: string;
let project: string;

/** The scratch root and its registered project, for the running test. */
export function threadRunPaths(): { root: string; project: string } {
  return { root, project };
}

/**
 * Register the fixture's hooks: a scratch home, SQLite and a project holding the workflows
 * above, with the console URL pinned, for each test.
 */
export function useThreadRunFixture(): void {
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
}

export interface Sent {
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

export interface Thread {
  sent: Sent[];
  /**
   * Type `text` in the thread, as `userId` when given, adopting `adoptRunId` when given, as
   * the run route declares it; resolves once it was handled.
   */
  type: (text: string, options?: { userId?: string; adoptRunId?: string }) => Promise<void>;
  /** Every run the thread's messages started or continued, settled. */
  settled: () => Promise<void>;
  userId: string;
}

export async function openThread(): Promise<Thread> {
  const codebase = await createCodebase({ name: 'project', default_cwd: project });
  await getOrCreateConversation('slack', THREAD, codebase.id);
  const { id: userId } = await findOrCreateUserByPlatformIdentity('slack', 'U1');
  const sent: Sent[] = [];
  const platform = threadPlatform(sent);
  const locks = new ConversationLockManager();
  const detached: Promise<void>[] = [];
  // What the attention operations read: the chat agent reads and answers the queue.
  const operatorDeps = operatorDepsWith({
    queue: operatorAttentionQueue(createWorkflowStore(), createWorkflowHostStore().isolation),
    operations: createSqlWorkflowOperations(),
  });
  const type: Thread['type'] = (text, options = {}) =>
    new Promise<void>((resolve, reject) => {
      locks
        .acquireLock(THREAD, async () => {
          await handleMessage(platform, THREAD, text, {
            operatorDeps,
            actor: { kind: 'user', userId: options.userId ?? userId },
            ...(options.adoptRunId ? { workflowAdoptRunId: options.adoptRunId } : {}),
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

export async function runOf(name: string): Promise<{ id: string; user_id: string | null }> {
  const { rows } = await getDatabase().query<{ id: string; user_id: string | null }>(
    'SELECT id, user_id FROM remote_agent_workflow_runs WHERE workflow_name = $1',
    [name]
  );
  const run = rows[0];
  if (!run) throw new Error(`no run of ${name}`);
  return run;
}

export async function waitFor(
  check: () => Promise<boolean> | boolean,
  what: string
): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

export const status = (runId: string): Promise<string | null> =>
  createWorkflowDeps().store.getWorkflowRunStatus(runId);

/** The first message sent to the thread that contains `text`. */
export function inThread(thread: Thread, text: string): Sent | undefined {
  return thread.sent.find(message => message.to === THREAD && message.text.includes(text));
}

/** The message sent to the thread that contains `text`, once it is sent. */
export async function postedInThread(thread: Thread, text: string): Promise<Sent> {
  await waitFor(() => inThread(thread, text) !== undefined, `"${text}" in the thread`);
  const message = inThread(thread, text);
  if (!message) throw new Error(`no message with "${text}"`);
  return message;
}

/**
 * Wait until `runId` is paused at `node` and its executor has released the run's live-owner
 * endpoint. The executor writes the pause before it closes that endpoint, so an abandon or
 * cancel that arrives in between finds an owner it cannot stop and is refused.
 */
export async function paused(runId: string, node: 'review' | 'ask'): Promise<void> {
  await waitFor(async () => {
    const run = await createWorkflowDeps().store.getWorkflowRun(runId);
    return (
      run?.status === 'paused' &&
      (run.metadata.wait as { nodeId?: string } | undefined)?.nodeId === node &&
      (await probeRunOwner(runId)) === 'absent'
    );
  }, `run ${runId} to pause at ${node} with its owner released`);
}
