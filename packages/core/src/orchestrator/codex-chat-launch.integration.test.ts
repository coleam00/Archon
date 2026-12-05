// @archon-test-isolated
import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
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
  'Codex chat links only the launches for the same task across %s turns',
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
  const steps = [
    { workflow: 'collect-changes', prompt: 'Collect the changes for those notes', sameTask: true },
    { workflow: 'inventory', prompt: 'Separately, list the project files', sameTask: false },
    {
      workflow: 'draft-notes',
      prompt: 'Now draft those release notes from the changes',
      sameTask: true,
    },
  ];
  for (const { workflow } of steps) {
    const node =
      workflow === 'draft-notes'
        ? 'wait:\n      attention: Launch reached the engine'
        : 'bash: echo done';
    await writeFile(
      join(project, '.archon', 'workflows', `${workflow}.yaml`),
      `name: ${workflow}
description: Harmless launch proof
worktree:
  enabled: false
nodes:
  - id: review
    ${node}
`
    );
  }
  registerBuiltinProviders();
  const registration = getRegistration('codex');
  clearRegistry();
  let missId: string | undefined;
  let step: (typeof steps)[number] | undefined;
  const server = createFakeAppServer(() => ({
    toolCalls: [
      step === undefined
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
              workflow: step.workflow,
              project: 'fixture',
              prompt: step.prompt,
              ...(step.sameTask ? { miss_id: missId } : {}),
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
  let backgroundDone = Promise.withResolvers<void>();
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
  const beforeExecution: { runId: string; workflow: string }[] = [];
  const submit = InProcessWorkflowEngine.prototype.submit;
  const observe = spyOn(InProcessWorkflowEngine.prototype, 'submit').mockImplementation(
    async function (this: InProcessWorkflowEngine, input) {
      const runId = input.options?.preCreatedRun?.id;
      if (runId) {
        const { rowCount } = await getDatabase().query(
          'SELECT run_id FROM remote_agent_route_miss_runs WHERE miss_id = $1 AND run_id = $2',
          [missId, runId]
        );
        if (rowCount) beforeExecution.push({ runId, workflow: input.workflow.name });
      }
      return submit.call(this, input);
    }
  );
  try {
    await handleMessage(platform, conversationId, 'Draft release notes', {
      actor: { kind: 'operator' },
    });
    const { rows: misses } = await getDatabase().query<{ id: string }>(
      'SELECT id FROM remote_agent_route_misses WHERE conversation_id = $1',
      [conversation.id]
    );
    expect(misses).toHaveLength(1);
    missId = misses[0].id;
    expect(server.processes[0].toolResponses[0].result.contentItems).toContainEqual({
      type: 'inputText',
      text: expect.stringContaining(missId),
    });
    for (const launch of steps) {
      step = launch;
      backgroundDone = Promise.withResolvers<void>();
      await handleMessage(platform, conversationId, step.prompt, { actor: { kind: 'operator' } });
      expect(server.processes.at(-1)?.toolResponses[0].result.success).toBe(true);
      if (dispatch === 'background') await backgroundDone.promise;
    }
    const { rows: runs } = await getDatabase().query<{
      id: string;
      workflow_name: string;
      status: string;
    }>(
      'SELECT id, workflow_name, status FROM remote_agent_workflow_runs WHERE parent_conversation_id = $1',
      [conversation.id]
    );
    expect(runs).toHaveLength(3);
    expect(runs.map(run => [run.workflow_name, run.status]).sort()).toEqual([
      ['collect-changes', 'completed'],
      ['draft-notes', 'paused'],
      ['inventory', 'completed'],
    ]);
    const linked = await getDatabase().query<{ runId: string; workflow: string }>(
      `SELECT s.run_id AS "runId", r.workflow_name AS workflow FROM remote_agent_route_miss_runs s
       JOIN remote_agent_workflow_runs r ON r.id = s.run_id WHERE s.miss_id = $1 ORDER BY s.position`,
      [missId]
    );
    expect(linked.rows.map(run => run.workflow)).toEqual(['collect-changes', 'draft-notes']);
    expect(linked.rows).toEqual(beforeExecution);
    const { getWorkflowRun } = await import('../db/workflows');
    const run = await getWorkflowRun(linked.rows[1].runId);
    expect(run?.metadata.wait).toMatchObject({ kind: 'attention', nodeId: 'review' });
  } finally {
    observe.mockRestore();
    resolveBinary.mockRestore();
  }
}
