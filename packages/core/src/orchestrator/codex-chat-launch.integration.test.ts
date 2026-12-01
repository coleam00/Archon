// @archon-test-isolated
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
import { handleMessage } from './orchestrator-agent';

const originalHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
const originalRouteLearning = process.env.ARCHON_ROUTE_LEARNING_DISABLED;
let root: string | undefined;

afterEach(async () => {
  await closeDatabase();
  if (originalHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  if (originalRouteLearning === undefined) delete process.env.ARCHON_ROUTE_LEARNING_DISABLED;
  else process.env.ARCHON_ROUTE_LEARNING_DISABLED = originalRouteLearning;
  clearRegistry();
  if (root) await removeTempTree(root);
});

test.each(['foreground', 'background'] as const)(
  'Codex chat links the missed task to its %s run',
  verifyMissRecovery
);

async function verifyMissRecovery(dispatch: 'foreground' | 'background'): Promise<void> {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-codex-launch-')));
  process.env.ARCHON_HOME = join(root, 'home');
  delete process.env.DATABASE_URL;
  delete process.env.ARCHON_ROUTE_LEARNING_DISABLED;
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
  let missId: string | undefined;
  const server = createFakeAppServer(() => ({
    toolCalls: [
      missId === undefined
        ? {
            threadId: THREAD_ID,
            turnId: TURN_ID,
            callId: 'miss',
            namespace: null,
            tool: 'report_workflow_no_match',
            arguments: { label: 'draft release notes' },
          }
        : {
            threadId: THREAD_ID,
            turnId: TURN_ID,
            callId: 'launch',
            namespace: null,
            tool: 'invoke_workflow',
            arguments: {
              workflow: 'chat-launch',
              project: 'fixture',
              prompt: 'start the harmless workflow',
              miss_id: missId,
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
  const backgroundDone = Promise.withResolvers<void>();
  const platform: IPlatformAdapter = {
    capabilities: { messagePersistence: 'adapter', defaultWorkflowDispatch: dispatch },
    sendMessage: async () => {},
    prepareBackgroundConversation: async () => async () => {
      backgroundDone.resolve();
    },
    ensureThread: async id => id,
    getStreamingMode: () => 'batch',
    getPlatformType: () => 'web',
    start: async () => {},
    stop: () => {},
  };
  try {
    await handleMessage(platform, conversationId, 'Draft release notes', {
      actor: { kind: 'operator' },
    });
    const { rows: misses } = await getDatabase().query<{ id: string; run_id: string | null }>(
      'SELECT id, run_id FROM remote_agent_route_misses WHERE conversation_id = $1',
      [conversation.id]
    );
    expect(misses).toHaveLength(1);
    missId = misses[0].id;
    expect(misses[0].run_id).toBeNull();
    expect(server.processes[0].toolResponses[0].result.contentItems).toContainEqual({
      type: 'inputText',
      text: expect.stringContaining(missId),
    });
    await handleMessage(platform, conversationId, 'Use the harmless workflow for those notes', {
      actor: { kind: 'operator' },
    });
    expect(server.processes[1].toolResponses[0].result.success).toBe(true);
    const { rows } = await getDatabase().query<{ id: string; parent_conversation_id: string }>(
      "SELECT id, parent_conversation_id FROM remote_agent_workflow_runs WHERE workflow_name = 'chat-launch'"
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].parent_conversation_id).toBe(conversation.id);
    if (dispatch === 'background') await backgroundDone.promise;
    const linked = await getDatabase().query<{ run_id: string }>(
      'SELECT run_id FROM remote_agent_route_misses WHERE id = $1',
      [missId]
    );
    expect(linked.rows[0].run_id).toBe(rows[0].id);
    const { getWorkflowRun } = await import('../db/workflows');
    const run = await getWorkflowRun(rows[0].id);
    expect(run?.status).toBe('paused');
    expect(run?.metadata.wait).toMatchObject({ kind: 'attention', nodeId: 'review' });
  } finally {
    resolveBinary.mockRestore();
  }
}
