// @archon-test-isolated
import { describe, it, expect, beforeEach, afterEach, setSystemTime } from 'bun:test';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { removeTempTree } from '@archon/paths/test-utils';
import { getProviderCapabilities } from '@archon/providers';
import type { ProviderEvent } from '@archon/provider-contract';
import {
  createMockStore,
  withProviderCapabilities,
  mockProviderRegistry,
  mockSendQueryDag,
  createMockDeps,
  persistedEvents,
  minimalConfig,
  dagOptions,
  makeWorkflowRun,
} from './test-utils';
import { executeDagWorkflow } from '../dag-executor';

type Work = 'stalls' | 'progresses' | 'refuses';

/** An agent node or a one-iteration loop node that completes after its iteration. */
function nodeOf(kind: 'agent' | 'loop') {
  return kind === 'agent'
    ? {
        id: 'ci',
        kind: 'agent' as const,
        source: { kind: 'command' as const, name: 'my-cmd' },
        idle_timeout: 5_000,
      }
    : {
        id: 'ci',
        kind: 'loop' as const,
        idle_timeout: 5_000,
        loop: { prompt: 'Check CI', max_iterations: 1, until_bash: 'true', fresh_context: false },
      };
}

describe('messages to a running agent', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `stall-message-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(testDir, '.archon', 'commands'), { recursive: true });
    await writeFile(join(testDir, '.archon', 'commands', 'my-cmd.md'), 'Check CI');
    mockSendQueryDag.mockClear();
  });

  afterEach(async () => {
    setSystemTime();
    await removeTempTree(testDir);
  });

  async function runNode(kind: 'agent' | 'loop', provider: 'claude' | 'codex' | 'pi', work: Work) {
    const store = createMockStore();
    const workflowRun = makeWorkflowRun(`stall-message-${kind}-${provider}-${work}`);
    store.getWorkflowRunStatus.mockImplementation(async () => workflowRun.status);
    store.getWorkflowRun.mockImplementation(async () => workflowRun);
    store.setToolCallAttention.mockImplementation(async (_run, _stream, calls) => {
      workflowRun.metadata.tool_call_attention = calls;
      return true;
    });
    const received: string[] = [];
    let offered = false;
    let signal: AbortSignal | undefined;
    mockSendQueryDag.mockImplementation(async function* (_prompt, _cwd, _session, options) {
      signal = options?.abortSignal;
      offered = options?.turnMessages !== undefined;
      if (work === 'progresses') {
        const task = { type: 'subtask', taskId: 'watch', taskType: 'local_bash' } as const;
        yield { ...task, status: 'started' };
        // Each running update comes before the threshold passes, so nothing stalls.
        for (let tick = 0; tick < 5; tick++) {
          setSystemTime(new Date(Date.now() + 10));
          yield { ...task, status: 'running' } satisfies ProviderEvent;
        }
        yield { ...task, status: 'completed' };
      } else {
        yield { type: 'tool_call', toolCallId: 'call', name: 'Bash', title: 'sleep 900' };
        // The call outlives the threshold with no progress.
        setSystemTime(new Date(Date.now() + 100));
        yield { type: 'agent_thought_chunk', text: 'waiting' };
        if (options?.turnMessages) {
          const next = await options.turnMessages[Symbol.asyncIterator]().next();
          if (next.done !== true) {
            received.push(next.value.text);
            if (work === 'refuses') next.value.refused('no active turn to steer');
            else next.value.delivered();
          }
        }
        yield { type: 'tool_call_update', toolCallId: 'call', status: 'completed' };
      }
      yield { type: 'agent_message_chunk', text: 'DONE' };
      yield { type: 'result', sessionId: 'session' };
      yield { type: 'settled' };
    });
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(
          store,
          withProviderCapabilities(mockProviderRegistry, provider, {
            ...getProviderCapabilities(provider),
            backgroundWork: 'reported',
          })
        ),
        workflowProvider: provider,
        config: {
          ...minimalConfig,
          workflows: { autoResumeOnQuotaReset: false, toolCallAttentionMs: 20 },
        },
        cwd: testDir,
        workflow: { name: 'stall-message', nodes: [nodeOf(kind)] },
        workflowRun,
      })
    );
    const events = persistedEvents(store);
    return {
      received,
      offered,
      aborted: signal?.aborted === true,
      completed: events.some(event => event.event_type === 'node_completed'),
      messages: events.filter(event => event.event_type === 'stall_message'),
    };
  }

  it.each(['agent', 'loop'] as const)(
    'a stalled %s receives one message in its session and completes without an operator',
    async kind => {
      const outcome = await runNode(kind, 'claude', 'stalls');
      expect(outcome.completed).toBe(true);
      expect(outcome.aborted).toBe(false);
      expect(outcome.received).toHaveLength(1);
      expect(outcome.received[0]).toContain('Bash ("sleep 900")');
      expect(outcome.messages).toEqual([
        expect.objectContaining({
          step_name: 'ci',
          data: expect.objectContaining({
            sent: true,
            sender: 'engine',
            provider: 'claude',
            count: 1,
            limit: 2,
            text: outcome.received[0],
            ...(kind === 'loop' ? { iteration: 1 } : {}),
          }),
        }),
      ]);
    }
  );

  it('a session that keeps reporting progress gets no message', async () => {
    const outcome = await runNode('agent', 'claude', 'progresses');
    expect(outcome.offered).toBe(true);
    expect(outcome.completed).toBe(true);
    expect(outcome.messages).toEqual([]);
  });

  it('a message the provider refuses is recorded as refused, not as delivered', async () => {
    const outcome = await runNode('agent', 'codex', 'refuses');
    expect(outcome.completed).toBe(true);
    expect(outcome.messages.map(event => event.data)).toEqual([
      {
        sent: false,
        reason: 'provider_refused',
        provider: 'codex',
        count: 1,
        limit: 2,
        error: 'no active turn to steer',
      },
    ]);
  });

  it.each(['agent', 'loop'] as const)(
    'an operator message to a running %s reaches its session, and one it cannot take any more is recorded',
    async kind => {
      const store = createMockStore();
      const workflowRun = makeWorkflowRun(`operator-message-${kind}`);
      const steer = async (messageId: string): Promise<void> => {
        const started = persistedEvents(store).find(event => event.event_type === 'node_started');
        const attempt = started?.data?.attempt as { id: string };
        await store.createWorkflowEvent({
          workflow_run_id: workflowRun.id,
          event_type: 'operator_message',
          step_name: 'ci',
          data: {
            state: 'requested',
            messageId,
            attemptId: attempt.id,
            text: 'skip the slow suite',
            via: 'cli',
            by: null,
            byProof: null,
            fromRun: null,
          },
        });
      };
      store.listEventsForRuns.mockImplementation(async (ids, types) => {
        const rows = persistedEvents(store).map((event, index) => ({
          id: String(index),
          workflow_run_id: workflowRun.id,
          event_type: event.event_type,
          step_index: null,
          step_name: event.step_name ?? null,
          data: event.data ?? {},
          created_at: new Date().toISOString(),
        }));
        return new Map(
          ids.map(id => [id, rows.filter(row => types.some(type => type === row.event_type))])
        );
      });
      const received: string[] = [];
      mockSendQueryDag.mockImplementation(async function* (_prompt, _cwd, _session, options) {
        await steer('in-time');
        yield { type: 'agent_thought_chunk', text: 'working' };
        for await (const message of options?.turnMessages ?? []) {
          received.push(message.text);
          message.delivered();
          break;
        }
        await steer('too-late');
        yield { type: 'agent_message_chunk', text: 'DONE' };
        yield { type: 'result', sessionId: 'session' };
        yield { type: 'settled' };
      });
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          workflowProvider: 'claude',
          cwd: testDir,
          workflow: { name: 'operator-message', nodes: [nodeOf(kind)] },
          workflowRun,
        })
      );
      expect(received).toEqual([expect.stringContaining('skip the slow suite')]);
      const outcomes = persistedEvents(store)
        .filter(event => event.event_type === 'operator_message')
        .map(event => event.data)
        .filter(data => data?.state !== 'requested');
      expect(outcomes).toEqual([
        expect.objectContaining({ messageId: 'in-time', state: 'delivered' }),
        expect.objectContaining({
          messageId: 'too-late',
          state: 'not_delivered',
          reason: 'step_ended',
        }),
      ]);
    }
  );

  it('a provider that cannot take a message gets none, and the stall is recorded', async () => {
    const outcome = await runNode('agent', 'pi', 'stalls');
    expect(outcome.offered).toBe(false);
    expect(outcome.completed).toBe(true);
    expect(outcome.messages.map(event => event.data)).toEqual([
      { sent: false, reason: 'provider_unsupported', provider: 'pi' },
    ]);
  });
});
