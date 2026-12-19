// @archon-test-isolated
import { operatorDepsWith } from '../test/operator-deps';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { clearRegistry, getRegistration, registerProvider } from '@archon/providers/registry';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { CodexProvider } from '@archon/providers/codex/provider';
import * as binaryResolver from '@archon/providers/codex/binary-resolver';
import {
  createFakeAppServer,
  THREAD_ID,
  TURN_ID,
} from '../../../providers/src/test/codex-app-server-fake';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import { createCodebase } from '../db/codebases';
import { getOrCreateConversation, updateConversationTitle } from '../db/conversations';
import { setPlatformPolicies } from '../platforms/registry';
import type { IPlatformAdapter } from '../types';
import { runStartDeps, type RunStarted } from '../operations/run-start-operation';
import { createSqlWorkflowHost } from '../workflows/sql-host';
import { handleMessage } from './orchestrator-agent';

const originalHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
let root: string | undefined;

afterEach(async () => {
  await closeDatabase();
  if (originalHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  clearRegistry();
  if (root) await removeTempTree(root);
});

/**
 * The Codex chat's typed `invoke_workflow` reaches the real dispatch, which writes a persisted
 * start for this conversation through the operator table's `runStart` on real SQLite. No host
 * drains it here: admission, the worker and streaming are the server's, proven in its
 * chat-start integration tests.
 */
test('Codex chat starts a persisted workflow through the typed tool and runStart', async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-codex-launch-')));
  process.env.ARCHON_HOME = join(root, 'home');
  delete process.env.DATABASE_URL;
  resetDatabase();
  setPlatformPolicies([]);
  await mkdir(process.env.ARCHON_HOME, { recursive: true });
  await writeFile(join(process.env.ARCHON_HOME, 'config.yaml'), 'defaultAssistant: codex\n');
  const project = join(root, 'project');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  await writeFile(
    join(project, '.archon', 'workflows', 'chat-launch.yaml'),
    `name: chat-launch
description: Harmless launch proof
worktree:
  enabled: false
nodes:
  - id: review
    wait:
      attention: Launch reached the engine
`
  );
  registerBuiltinProviders();
  const registration = getRegistration('codex');
  clearRegistry();
  const server = createFakeAppServer(() => ({
    toolCalls: [
      {
        threadId: THREAD_ID,
        turnId: TURN_ID,
        callId: 'launch',
        namespace: null,
        tool: 'invoke_workflow',
        arguments: {
          workflow: 'chat-launch',
          project: 'fixture',
          prompt: 'start the harmless workflow',
        },
      },
    ],
  }));
  registerProvider({ ...registration, factory: () => new CodexProvider(server, 1) });
  const resolveBinary = spyOn(binaryResolver, 'resolveCodexBinaryPath').mockResolvedValue(
    '/fixture/codex'
  );
  const codebase = await createCodebase({
    name: 'fixture',
    kind: 'folder',
    default_cwd: project,
    ai_assistant_type: 'codex',
  });
  const conversationId = crypto.randomUUID();
  const conversation = await getOrCreateConversation('web', conversationId, codebase.id);
  await updateConversationTitle(conversation.id, 'Launch proof');
  const platform: IPlatformAdapter = {
    capabilities: { messagePersistence: 'adapter' },
    sendMessage: async () => {},
    ensureThread: async id => id,
    getStreamingMode: () => 'batch',
    getPlatformType: () => 'web',
    start: async () => {},
    stop: () => {},
  };
  // As the server builds them (`serverOperatorDeps`), with no host draining the start.
  const host = createSqlWorkflowHost();
  const operatorDeps = operatorDepsWith({
    runTargets: { store: host.deps.store, codebases: host.records.codebases },
    ...runStartDeps(host, {
      hostId: async () => 'codex-launch-host',
      started: async () => undefined,
      runAs: async () => 'operator-user',
      discoveryCwd: undefined,
      distinctUsers: () => false,
    }),
  });
  const started: RunStarted[] = [];
  try {
    await handleMessage(platform, conversationId, 'Launch the harmless workflow', {
      operatorDeps,
      actor: { kind: 'operator' },
      onRunStarted: start => started.push(start),
    });
    expect(server.processes[0].toolResponses[0].result.success).toBe(true);
    expect(started).toMatchObject([{ workflowName: 'chat-launch', status: 'pending' }]);
    const { rows } = await getDatabase().query<{ intent: string; start_overrides: string }>(
      'SELECT intent, start_overrides FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1',
      [started[0]?.receiptId]
    );
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].intent).launch.workflowName).toBe('chat-launch');
    expect(JSON.parse(rows[0].start_overrides).conversation).toBe(conversation.id);
  } finally {
    resolveBinary.mockRestore();
  }
});
