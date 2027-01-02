/**
 * Chat conversations on real SQLite, the real engine and the server's real resource-start
 * host, for the chat-start integration tests: every message typed goes through core
 * `handleMessage` under its conversation's lock, as a chat host delivers it, and is answered by
 * the real chat turn with a scripted provider in the model's place (`scriptAssistant`). A start
 * its `runStart` tool makes is drained by this server's host (`createServerResourceStartHost`),
 * as the server wires it (`serverOperatorDeps`).
 */
import { afterEach, beforeEach, expect, mock } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultPlatformPolicies } from '@archon/adapters/platform-policies';
import {
  type AttachedFile,
  ConversationLockManager,
  handleMessage,
  type IPlatformAdapter,
} from '@archon/core';
import { createCodebase } from '@archon/core/db/codebases';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { getOrCreateConversation } from '@archon/core/db/conversations';
import { findOrCreateUserByPlatformIdentity } from '@archon/core/db/users';
import { operatorAttentionQueue } from '@archon/core/operations/attention-queue';
import { runStartDeps, type RunStarted } from '@archon/core/operations/run-start-operation';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { probeRunOwner } from '@archon/core/services/run-live-owner';
import { operatorDepsWith } from '@archon/core/test/operator-deps';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import type { MessageMetadata } from '@archon/core/types';
import {
  createSqlWorkflowHost,
  createSqlWorkflowOperations,
} from '@archon/core/workflows/sql-host';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { clearRegistry, getRegistration, registerProvider } from '@archon/providers/registry';
import type { IAgentProvider, NativeTool } from '@archon/providers/types';
import type { IWorkflowEngine } from '@archon/workflows/engine-port';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import {
  createServerResourceStartHost,
  type ServerResourceStartHost,
} from '../services/resource-start-hosting';
import { serverContinueRun } from '../services/workflow-resume-service';

/** Pauses at two attention waits, in the project checkout, so it holds that checkout. */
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
`;
export const NEXT = `name: next
description: runs once the checkout is free
worktree:
  enabled: false
nodes:
  - id: mark
    bash: echo next-result-7f3a
`;
export const NEEDS_INPUT = `name: needs-input
description: cannot start without its label
inputs:
  label:
    required: true
nodes:
  - id: show
    bash: echo label
`;
/** Works in a worktree and leaves an untracked file there, so release keeps the worktree. */
export const MARK_WT = `name: mark-wt
description: marks its worktree
nodes:
  - id: mark
    bash: echo mark >> untracked-mark && echo mark-done
`;
/** Works in a worktree and leaves it clean, so only a conversation keeping it saves it at release. */
export const CLEAN_WT = `name: clean-wt
description: leaves its worktree clean
nodes:
  - id: clean
    bash: echo clean-done
`;

export const THREAD = 'C1:1700000000.000100';
export const WEB = 'web-conversation-1';
const HOST_ID = 'chat-start-host';

const saved = {
  home: process.env.ARCHON_HOME,
  databaseUrl: process.env.DATABASE_URL,
  publicUrl: process.env.ARCHON_PUBLIC_URL,
};
let root: string;
let project: string;

/** The scratch root and its registered project's checkout, for the running test. */
export function chatStartPaths(): { root: string; project: string } {
  return { root, project };
}

/**
 * Write the project's config. Every start loads its workflows twice, so the bundled ones are
 * left out; `extra` adds settings after that.
 */
export async function writeProjectConfig(extra = ''): Promise<void> {
  await writeFile(
    join(project, '.archon', 'config.yaml'),
    `defaults:\n  loadDefaultWorkflows: false\n${extra}`
  );
}

/**
 * Register the fixture's hooks: a scratch home, SQLite and a project holding the workflows
 * above, with the console URL pinned, for each test.
 */
export function useChatStartFixture(): void {
  beforeEach(async () => {
    registerBuiltinProviders();
    // As the server sets them, with a chat plugin's for Slack, so a completed run's worktree
    // is released or kept by what it holds, not because its platform is unknown.
    setPlatformPolicies([
      ...defaultPlatformPolicies,
      { id: 'slack', workspaceRetention: 'age-based' },
    ]);
    root = await realpath(await mkdtemp(join(tmpdir(), 'archon-chat-start-')));
    process.env.ARCHON_HOME = join(root, 'home');
    // The announcement and the result card read the console URL; the tests pin it.
    process.env.ARCHON_PUBLIC_URL = 'https://archon.example.test';
    await mkdir(process.env.ARCHON_HOME, { recursive: true });
    await writeFile(join(process.env.ARCHON_HOME, 'config.yaml'), 'defaultAssistant: claude\n');
    delete process.env.DATABASE_URL;
    resetDatabase();
    project = join(root, 'project');
    await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
    await writeProjectConfig();
    for (const [name, body] of [
      ['gated', GATED],
      ['next', NEXT],
      ['needs-input', NEEDS_INPUT],
      ['mark-wt', MARK_WT],
      ['clean-wt', CLEAN_WT],
    ])
      await writeFile(join(project, '.archon', 'workflows', `${name}.yaml`), body);
    // The drain starts in a git project's checkout, or in a worktree cut from it.
    initGitProject(project);
  });

  afterEach(async () => {
    clearRegistry();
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

/**
 * Make `checkout` a git repository on `main` with one commit, pushed to a local origin, so
 * a completed run's worktree is kept only for what it holds that no remote has.
 */
export function initGitProject(checkout: string): void {
  const origin = `${checkout}-origin.git`;
  for (const [cwd, args] of [
    [root, ['init', '-q', '--bare', '--initial-branch=main', origin]],
    [checkout, ['init', '-q', '--initial-branch=main']],
    [checkout, ['add', '-A']],
    [checkout, ['commit', '-q', '-m', 'base']],
    [checkout, ['remote', 'add', 'origin', origin]],
    [checkout, ['push', '-q', 'origin', 'main']],
  ] as const) {
    const git = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd,
    });
    expect(git.exitCode, git.stderr.toString()).toBe(0);
  }
}

/** Calls one of the chat turn's tools and returns its answer. */
type AssistantCall = (
  tool: string,
  input: Record<string, unknown>
) => Promise<Record<string, unknown>>;

/** Put a scripted provider in the model's place: `act` is what it does in each reply from now on. */
export function scriptAssistant(act: (call: AssistantCall) => Promise<void>): void {
  const claude = getRegistration('claude');
  const scripted: IAgentProvider = {
    getType: () => 'claude',
    getCapabilities: () => claude.capabilities,
    listModels: () => Promise.reject(new Error('the chat asks for no model list')),
    checkCredential: () => Promise.reject(new Error('the chat checks no credential')),
    async *sendQuery(_prompt, _cwd, _session, options) {
      const tools: readonly NativeTool[] = options?.nativeTools ?? [];
      // A query without the chat's tools is the one that titles the conversation.
      if (tools.length > 0)
        await act(async (name, input) => {
          const tool = tools.find(candidate => candidate.name === name);
          if (tool === undefined) throw new Error(`the turn has no ${name} tool`);
          return JSON.parse(await tool.handler(input)) as Record<string, unknown>;
        });
      yield { type: 'agent_message_chunk', text: 'Done as asked.' };
      yield { type: 'result', sessionId: 'session-1' };
    },
  };
  clearRegistry();
  registerProvider({ ...claude, factory: () => scripted });
}

/**
 * Script the assistant to start `workflow` in the project `project` once per reply. The returned
 * function gives the last start's answer, as the assistant reads it.
 */
export function scriptStart(workflow: string): () => Record<string, unknown> {
  let answer: Record<string, unknown> | undefined;
  scriptAssistant(async call => {
    answer = await call('runStart', { workflow, project: 'project', message: 'go' });
  });
  return () => {
    if (answer === undefined) throw new Error(`the assistant started no ${workflow}`);
    return answer;
  };
}

export interface Sent {
  to: string;
  text: string;
  metadata?: MessageMetadata;
}

/** A chat plugin's platform (`slack`), or the web's, which shows worker conversations. */
function chatPlatform(type: 'slack' | 'web', sent: Sent[]): IPlatformAdapter {
  return {
    capabilities: { messagePersistence: 'core' },
    sendMessage: mock(async (to: string, text: string, metadata?: MessageMetadata) => {
      sent.push({ to, text, ...(metadata ? { metadata } : {}) });
    }),
    ensureThread: async id => id,
    getStreamingMode: () => 'batch',
    getPlatformType: () => type,
    start: async () => {},
    stop: () => {},
    ...(type === 'web' ? { prepareBackgroundConversation: async () => async () => {} } : {}),
  };
}

export interface Chat {
  sent: Sent[];
  /** Each start a message handed `onRunStarted`: admitted or queued. */
  started: RunStarted[];
  userId: string;
  codebaseId: string;
  /** The server's resource-start host, whose `drain` the continuation tick calls. */
  serverStarts: ServerResourceStartHost;
  /** The operator deps chat starts over, for a start made outside chat. */
  operatorDeps: OperatorDeps;
  /** Type `text` in the Slack thread, or in the web conversation; resolves once handled. */
  type: (text: string, where?: 'slack' | 'web', attachedFiles?: AttachedFile[]) => Promise<void>;
  /** Ask the assistant there to start `workflow`; resolves to its `runStart` tool's answer. */
  start: (workflow: string, where?: 'slack' | 'web') => Promise<Record<string, unknown>>;
  /** Every run the host started has settled: its executor ended and its end was delivered. */
  settled: () => Promise<void>;
}

/**
 * Operator deps as the server builds them (`serverOperatorDeps`) over real SQLite and the real
 * engine: a `runStart` is recorded for this server's resource-start host and drained at once,
 * streaming to `platforms`, and a resumed run continues there. `submitted` keeps each run's result, so a test can wait for every
 * run it started before its database closes.
 */
export function drainingOperatorDeps(
  platforms: Parameters<typeof createServerResourceStartHost>[2]
): {
  operatorDeps: OperatorDeps;
  serverStarts: ServerResourceStartHost;
  submitted: Promise<WorkflowExecutionResult>[];
} {
  const sqlHost = createSqlWorkflowHost();
  const submitted: Promise<WorkflowExecutionResult>[] = [];
  const real = sqlHost.engine;
  const engine: IWorkflowEngine = {
    submit: input => {
      const result = real.submit(input);
      submitted.push(result);
      return result;
    },
    resume: input => real.resume(input),
    subscribe: (runId, listener, options) => real.subscribe(runId, listener, options),
    watchAttention: (listener, options) => real.watchAttention(listener, options),
  };
  const host = { ...sqlHost, engine };
  const serverStarts = createServerResourceStartHost([HOST_ID], host, platforms);
  const operatorDeps = operatorDepsWith({
    queue: operatorAttentionQueue(createWorkflowStore(), host.records.isolation, 'wakes'),
    operations: createSqlWorkflowOperations(),
    runTargets: { store: host.deps.store, codebases: host.records.codebases },
    continueRun: serverContinueRun(platforms, { sendMessage: async () => {} }),
    hostWaking: 'wakes',
    drainsHost: hostId => hostId === HOST_ID,
    ...runStartDeps(host, {
      hostId: async () => HOST_ID,
      // As the server's: a start the drain refuses is read back from its receipt, not thrown.
      started: async () => {
        await serverStarts.drain();
      },
      runAs: async () => {
        throw new Error('these tests start as the chat user, never as the operator');
      },
      distinctUsers: () => false,
    }),
  });
  return { operatorDeps, serverStarts, submitted };
}

export async function openChat(): Promise<Chat> {
  const codebase = await createCodebase({ name: 'project', default_cwd: project });
  await getOrCreateConversation('slack', THREAD, codebase.id);
  await getOrCreateConversation('web', WEB, codebase.id);
  const { id: userId } = await findOrCreateUserByPlatformIdentity('slack', 'U1');
  const sent: Sent[] = [];
  const platforms = {
    slack: chatPlatform('slack', sent),
    web: chatPlatform('web', sent),
  };

  const { operatorDeps, serverStarts, submitted } = drainingOperatorDeps(
    new Map(Object.entries(platforms))
  );

  const started: RunStarted[] = [];
  const locks = new ConversationLockManager();
  const type: Chat['type'] = (text, where = 'slack', attachedFiles) => {
    const conversationId = where === 'slack' ? THREAD : WEB;
    return new Promise<void>((resolve, reject) => {
      locks
        .acquireLock(conversationId, async () => {
          await handleMessage(platforms[where], conversationId, text, {
            operatorDeps,
            attachedFiles,
            actor: { kind: 'user', userId },
            onRunStarted: start => started.push(start),
          });
          resolve();
        })
        .catch(reject);
    });
  };

  const settled = async (): Promise<void> => {
    // A run is prepared before it reaches the engine, so first wait for every run row to
    // leave `pending` and `running`, then for each executor to close its live-owner endpoint,
    // which it does last.
    await waitFor(async () => {
      const { rows } = await getDatabase().query<{ id: string; status: string }>(
        'SELECT id, status FROM remote_agent_workflow_runs'
      );
      if (rows.some(run => run.status === 'pending' || run.status === 'running')) return false;
      for (const run of rows) if ((await probeRunOwner(run.id)) !== 'absent') return false;
      return true;
    }, 'every run to settle or pause');
    // A run that ended in its executor gets its card after that; a paused one gets none.
    for (const result of await Promise.all(submitted)) {
      const runId = result.workflowRunId;
      if (runId !== undefined && !('paused' in result))
        await waitFor(() => resultCard(sent, runId) !== undefined, `the card of run ${runId}`);
    }
  };

  return {
    sent,
    started,
    userId,
    codebaseId: codebase.id,
    serverStarts,
    operatorDeps,
    type,
    start: async (workflow, where) => {
      const answer = scriptStart(workflow);
      await type(`run ${workflow}`, where);
      return answer();
    },
    settled,
  };
}

/** The result card posted for `runId`. */
export function resultCard(sent: readonly Sent[], runId: string): Sent | undefined {
  return sent.find(
    message =>
      message.metadata?.category === 'workflow_result' &&
      message.metadata.workflowResult?.runId === runId
  );
}

export interface RunRow {
  id: string;
  user_id: string | null;
  status: string;
  working_path: string | null;
  conversation_id: string | null;
  parent_conversation_id: string | null;
}

export async function runsOf(name: string): Promise<readonly RunRow[]> {
  const { rows } = await getDatabase().query<RunRow>(
    `SELECT id, user_id, status, working_path, conversation_id, parent_conversation_id
       FROM remote_agent_workflow_runs WHERE workflow_name = $1 ORDER BY started_at`,
    [name]
  );
  return rows;
}

export async function runOf(name: string): Promise<RunRow> {
  const [run] = await runsOf(name);
  if (!run) throw new Error(`no run of ${name}`);
  return run;
}

export async function conversationRow(platformConversationId: string): Promise<{
  id: string;
  codebase_id: string | null;
  isolation_env_id: string | null;
  cwd: string | null;
}> {
  const { rows } = await getDatabase().query<{
    id: string;
    codebase_id: string | null;
    isolation_env_id: string | null;
    cwd: string | null;
  }>(
    'SELECT id, codebase_id, isolation_env_id, cwd FROM remote_agent_conversations WHERE platform_conversation_id = $1',
    [platformConversationId]
  );
  const row = rows[0];
  if (!row) throw new Error(`no conversation ${platformConversationId}`);
  return row;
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

/** The first message sent to `to` that contains `text`. */
export function sentTo(chat: Chat, to: string, text: string): Sent | undefined {
  return chat.sent.find(message => message.to === to && message.text.includes(text));
}

/** The message sent to `to` that contains `text`, once it is sent. */
export async function posted(chat: Chat, to: string, text: string): Promise<Sent> {
  await waitFor(() => sentTo(chat, to, text) !== undefined, `"${text}" in ${to}`);
  const message = sentTo(chat, to, text);
  if (!message) throw new Error(`no message with "${text}"`);
  return message;
}

/**
 * Wait until `runId` is paused at `node` and its executor has released the run's live-owner
 * endpoint: an abandon that arrives in between finds an owner it cannot stop and is refused.
 */
export async function paused(runId: string, node: string): Promise<void> {
  const store = createWorkflowStore();
  await waitFor(async () => {
    const run = await store.getWorkflowRun(runId);
    return (
      run?.status === 'paused' &&
      (run.metadata.wait as { nodeId?: string } | undefined)?.nodeId === node &&
      (await probeRunOwner(runId)) === 'absent'
    );
  }, `run ${runId} to pause at ${node} with its owner released`);
}
