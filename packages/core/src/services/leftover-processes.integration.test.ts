// @archon-test-isolated
/**
 * A process an agent detaches from its shell, from the agent's turn to the operator's command:
 * the run ends, attention names the process once it has stayed, the command ends it, and the entry
 * is gone.
 */
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processTableSupported } from '@archon/paths/process-table';
import { removeTempTree } from '@archon/paths/test-utils';
import type { MessageChunk, SendQueryOptions } from '@archon/provider-contract';
import { getProviderCapabilities } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { attentionItemWithoutRunLines } from '@archon/workflows/attention-text';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import { setPlatformPolicies } from '../platforms/registry';
import { attentionQueueSource } from '../operations/attention-queue';
import { createSqlWorkflowHost } from '../workflows/sql-host';
import { createWorkflowDeps } from '../workflows/store-adapter';
import { LEFTOVER_STAYS_MS } from './leftover-processes';

const savedHome = process.env.ARCHON_HOME;
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'archon-left-behind-'));
  process.env.ARCHON_HOME = home;
  writeFileSync(join(home, 'config.yaml'), 'defaultAssistant: claude\n');
  delete process.env.DATABASE_URL;
  resetDatabase();
});
afterEach(async () => {
  await closeDatabase();
  process.env.ARCHON_HOME = savedHome;
  await removeTempTree(home);
});

test.skipIf(!processTableSupported)(
  'a process an agent detached is named with its ended run, and the command attention prints ends it',
  async () => {
    registerBuiltinProviders();
    setPlatformPolicies([{ id: 'test', workspaceRetention: 'retain' }]);
    /** Every process the agents started, by PID. */
    const started: number[] = [];
    const host = createSqlWorkflowHost({
      ...createWorkflowDeps(),
      // An agent whose shell starts a server in a group of its own and returns.
      getAgentProvider: () => ({
        getType: () => 'claude',
        getCapabilities: () => getProviderCapabilities('claude'),
        checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
        listModels: async () => ({ state: 'unsupported' as const }),
        sendQuery: async function* (
          _prompt: string,
          cwd: string,
          _session?: string,
          options?: SendQueryOptions
        ): AsyncGenerator<MessageChunk> {
          const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'server'], {
            cwd,
            detached: true,
            env: { ...process.env, ...options?.env },
            stdio: 'ignore',
          });
          child.unref();
          if (child.pid !== undefined) started.push(child.pid);
          yield { type: 'agent_message_chunk', text: 'started the server' };
          yield { type: 'result', sessionId: 'session' };
          yield { type: 'settled' };
        },
      }),
    });
    const conversationId = crypto.randomUUID();
    await getDatabase().query(
      `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
       VALUES ($1, 'test', $1)`,
      [conversationId]
    );
    const work = { id: 'work', prompt: 'Start the server' };
    const submit = async (name: string, nodes: Record<string, unknown>[]) => {
      const { workflowRunId } = await host.engine.submit({
        platform: {
          sendMessage: async () => {},
          getPlatformType: () => 'test',
          getStreamingMode: () => 'batch',
        },
        conversationId,
        origin: { conversationId },
        cwd: home,
        userMessage: 'goal',
        workflow: makeTestResolvedWorkflow({ name, mutates_checkout: false, nodes }),
      });
      if (workflowRunId === undefined) throw new Error('No run');
      return (await host.deps.store.getWorkflowRun(workflowRunId)) ?? undefined;
    };
    const left = async () =>
      (
        (await attentionQueueSource(host.deps.store, host.records.isolation).itemsWithoutRun?.()) ??
        []
      ).flatMap(item => ('kind' in item && item.kind === 'processes_left' ? [item] : []));
    try {
      const paused = await submit('paused', [
        work,
        { id: 'gate', depends_on: ['work'], wait: { attention: 'Go on?' } },
      ]);
      const ended = await submit('ended', [work]);
      expect([paused?.status, ended?.status]).toEqual(['paused', 'completed']);
      if (ended === undefined) throw new Error('No ended run');
      const [pausedPid, endedPid] = started;
      expect(started).toHaveLength(2);

      expect(await left()).toEqual([]);
      setSystemTime(Date.now() + 2 * LEFTOVER_STAYS_MS);
      // The paused run's process is its own; only the ended run's is listed.
      const items = await left();
      expect(items.map(({ found }) => found)).toMatchObject([
        { state: 'processes', run: { runId: ended.id }, processes: [{ pid: endedPid }] },
      ]);
      const lines = items.flatMap(attentionItemWithoutRunLines).join('\n');
      expect(lines).toContain(`process ${String(endedPid)}`);
      expect(lines).toContain(`archon workflow end-processes --run ${ended.id}`);

      expect(
        await host.operations.endRunProcesses(ended.id, undefined, { kind: 'operator' })
      ).toMatchObject([{ pid: endedPid, outcome: 'ended' }]);
      expect(await left()).toEqual([]);
      expect(() => process.kill(Number(pausedPid), 0)).not.toThrow();
    } finally {
      setSystemTime();
      for (const pid of started)
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // It ended, as the command should have it.
        }
    }
  }
);
