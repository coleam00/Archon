import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { LAST_ANSWER_RULE, type TurnMessage } from '@archon/provider-contract';
import {
  createAgentMessenger,
  type AgentMessengerOptions,
  type AgentMessengerPass,
} from './agent-messenger';
import { endOperatorMessages } from './operator-message';
import type { OperatorMessage } from './schemas/workflow-event';
import type { IWorkflowStore } from './store';
import type { StreamStall } from './tool-call-attention';

const MINUTE = 60_000;
const track = trackTempRoots();

type Row = Parameters<IWorkflowStore['createWorkflowEvent']>[0];

function harness(overrides: Partial<AgentMessengerOptions> = {}) {
  let time = 100 * MINUTE;
  const logDir = track(mkdtempSync(join(tmpdir(), 'agent-messenger-')));
  const rows: Row[] = [];
  const store: AgentMessengerOptions['store'] = {
    createWorkflowEvent: async row => {
      rows.push(row);
    },
    listEventsForRuns: async ([runId = ''], types) =>
      new Map([
        [
          runId,
          rows
            .filter(row => types.includes(row.event_type))
            .map((row, index) => ({
              id: String(index),
              workflow_run_id: runId,
              event_type: row.event_type,
              step_index: null,
              step_name: row.step_name ?? null,
              data: row.data ?? {},
              created_at: new Date(time).toISOString(),
            })),
        ],
      ]),
  };
  const options: AgentMessengerOptions = {
    store,
    logDir,
    runId: 'run',
    stepName: 'ci',
    attemptId: 'attempt-1',
    provider: 'claude',
    capabilities: { turnMessages: true },
    policy: { stallMessageLimit: 3, toolCallAttentionMs: 30 * MINUTE },
    now: () => time,
    ...overrides,
  };
  const dataOf = (type: Row['event_type']) =>
    rows.filter(row => row.event_type === type).map(row => row.data);
  return {
    options,
    messenger: createAgentMessenger(options),
    events: () => dataOf('stall_message'),
    operatorEvents: () => dataOf('operator_message'),
    request: (messageId: string, over: Partial<OperatorMessage> = {}, step = 'ci') =>
      store.createWorkflowEvent({
        workflow_run_id: 'run',
        event_type: 'operator_message',
        step_name: step,
        data: { state: 'requested', ...message(messageId), ...over },
      }),
    transcript: (): unknown[] => {
      const path = join(logDir, 'run.jsonl');
      if (!existsSync(path)) return [];
      return readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as unknown);
    },
    advance: (ms: number) => {
      time += ms;
    },
    at: (minutesAgo: number) => new Date(time - minutesAgo * MINUTE).toISOString(),
  };
}

const message = (messageId: string): OperatorMessage => ({
  messageId,
  attemptId: 'attempt-1',
  text: `text of ${messageId}`,
  via: 'cli',
  by: { declared: 'alice' },
  byProof: 'declared',
  fromRun: null,
});

function stallOf(h: ReturnType<typeof harness>, calls = 1): StreamStall {
  return Array.from({ length: calls }, (_, index) => ({
    streamId: 'stream',
    toolCallId: index === 0 ? 'call' : `subtask:task-${String(index)}`,
    raisedAt: h.at(0),
    name: index === 0 ? 'Bash' : 'local_bash',
    title: index === 0 ? 'bun test' : `watcher ${String(index)}`,
    startedAt: h.at(34),
    lastProgressAt: h.at(31),
  }));
}

/** A session that takes each message of the pass, as `report` says. */
function session(
  pass: AgentMessengerPass,
  report: (message: TurnMessage) => void = taken => {
    taken.delivered();
  }
): { texts: string[]; close(): Promise<void> } {
  const texts: string[] = [];
  const reading = (async () => {
    for await (const next of pass.turnMessages ?? []) {
      texts.push(next.text);
      report(next);
    }
  })();
  return {
    texts,
    async close() {
      // Every message queued so far is read before the turn ends.
      await Bun.sleep(0);
      await pass.close();
      await reading;
    },
  };
}

const countsOf = (h: ReturnType<typeof harness>) => h.events().map(data => data?.count);

describe('engine messages to a stalled session', () => {
  test('a message is sent only once a threshold has passed since the last, up to the limit', async () => {
    const h = harness();
    const pass = h.messenger.openPass();
    const live = session(pass);
    const check = async (stall: StreamStall | undefined) => {
      await pass.checkStall(stall);
      await Bun.sleep(0);
    };
    await check(undefined);
    expect(live.texts).toHaveLength(0);
    await check(stallOf(h));
    expect(live.texts).toHaveLength(1);
    h.advance(29 * MINUTE);
    await check(stallOf(h));
    expect(live.texts).toHaveLength(1);
    h.advance(MINUTE);
    await check(stallOf(h));
    expect(live.texts).toHaveLength(2);
    h.advance(30 * MINUTE);
    await check(stallOf(h));
    h.advance(60 * MINUTE);
    await check(stallOf(h));
    await live.close();
    expect(live.texts).toHaveLength(3);
    expect(countsOf(h)).toEqual([1, 2, 3]);
  });

  test('the count spans the passes of one attempt', async () => {
    const h = harness({ policy: { stallMessageLimit: 1, toolCallAttentionMs: 30 * MINUTE } });
    const first = h.messenger.openPass();
    await first.checkStall(stallOf(h));
    await session(first).close();
    const reask = h.messenger.openPass();
    h.advance(60 * MINUTE);
    await reask.checkStall(stallOf(h));
    await session(reask).close();
    expect(countsOf(h)).toEqual([1]);
  });

  test('a closed pass takes nothing and counts nothing', async () => {
    const h = harness({ policy: { stallMessageLimit: 1, toolCallAttentionMs: 30 * MINUTE } });
    const closed = h.messenger.openPass();
    await closed.close();
    await closed.checkStall(stallOf(h));
    const next = h.messenger.openPass();
    await next.checkStall(stallOf(h));
    await session(next).close();
    expect(countsOf(h)).toEqual([1]);
  });

  test('a provider that cannot take a message is recorded once per attempt, however long it stalls', async () => {
    const h = harness({ provider: 'pi', capabilities: {} });
    const first = h.messenger.openPass();
    expect(first.turnMessages).toBeUndefined();
    await first.checkStall(stallOf(h));
    h.advance(60 * MINUTE);
    await first.checkStall(stallOf(h));
    const second = h.messenger.openPass();
    await second.checkStall(stallOf(h));
    expect(h.events()).toEqual([{ sent: false, reason: 'provider_unsupported', provider: 'pi' }]);
  });

  test('a message is recorded once, as what became of it, in events and the transcript', async () => {
    const h = harness({ provider: 'codex' });
    const refusing = h.messenger.openPass();
    await refusing.checkStall(stallOf(h));
    await session(refusing, taken => {
      taken.refused('no active turn to steer');
    }).close();
    // No session reads this pass, so its turn ends before the message is taken.
    h.advance(60 * MINUTE);
    const unread = h.messenger.openPass();
    await unread.checkStall(stallOf(h));
    await unread.close();
    const expected = [
      {
        sent: false,
        reason: 'provider_refused',
        provider: 'codex',
        count: 1,
        limit: 3,
        error: 'no active turn to steer',
      },
      { sent: false, reason: 'turn_ended', provider: 'codex', count: 2, limit: 3 },
    ];
    expect(h.events()).toEqual(expected);
    expect(h.transcript()).toEqual(
      expected.map(data =>
        expect.objectContaining({ type: 'stall_message', step: 'ci', stall_message: data })
      )
    );
  });

  test('the text names the open work and how long it has shown no progress', async () => {
    const h = harness();
    const pass = h.messenger.openPass();
    await pass.checkStall(stallOf(h, 5));
    const live = session(pass);
    await live.close();
    const [text] = live.texts;
    expect(text).toContain('automatic message 1 of 3');
    expect(text).toContain('no progress has been reported for 31 minutes');
    expect(text).toContain('- tool call Bash ("bun test"), open for 34 minutes');
    expect(text).toContain('- background task local_bash ("watcher 1"), open for 34 minutes');
    expect(text).not.toContain('watcher 3');
    expect(text).toContain('- and 2 more');
  });
});

describe('operator messages', () => {
  test('each is handed over once and recorded with its sender, and the engine limit does not bind them', async () => {
    const h = harness({ policy: { stallMessageLimit: 0, toolCallAttentionMs: 30 * MINUTE } });
    await h.request('m1');
    await h.request('m2', { by: { userId: 'u1' }, byProof: null });
    await h.request('elsewhere', {}, 'other-step');
    const pass = h.messenger.openPass();
    await pass.checkStall(stallOf(h));
    await pass.takeOperatorMessages();
    await pass.takeOperatorMessages();
    const live = session(pass);
    await live.close();
    // A later pass of the attempt finds nothing left.
    const next = h.messenger.openPass();
    await next.takeOperatorMessages();
    const second = session(next);
    await second.close();

    expect(live.texts).toHaveLength(2);
    expect(second.texts).toEqual([]);
    expect(live.texts[0]).toContain('operator of this run (alice)');
    expect(live.texts[0]).toContain(LAST_ANSWER_RULE);
    expect(live.texts[0]).toEndWith('\n\ntext of m1');
    expect(h.events()).toEqual([]);
    const delivered = [
      { ...message('m1'), state: 'delivered', provider: 'claude' },
      {
        ...message('m2'),
        by: { userId: 'u1' },
        byProof: null,
        state: 'delivered',
        provider: 'claude',
      },
    ];
    expect(h.operatorEvents().slice(3)).toEqual(delivered);
    // Both outcomes settle at once and each appends its own row, so their order is not fixed.
    const transcript = h.transcript();
    expect(transcript).toHaveLength(delivered.length);
    for (const data of delivered)
      expect(transcript).toContainEqual(
        expect.objectContaining({ type: 'operator_message', step: 'ci', operator_message: data })
      );
  });

  test('one the provider refuses, or never confirms, is recorded as not delivered, with why', async () => {
    const h = harness({ provider: 'codex' });
    await h.request('m1');
    const refusing = h.messenger.openPass();
    await refusing.takeOperatorMessages();
    await session(refusing, taken => {
      taken.refused('no active turn to steer');
    }).close();
    await h.request('m2');
    const silent = h.messenger.openPass();
    await silent.takeOperatorMessages();
    await session(silent, () => undefined).close();
    const undelivered = { state: 'not_delivered', provider: 'codex' };
    expect(h.operatorEvents().filter(data => data?.state !== 'requested')).toEqual([
      {
        ...message('m1'),
        ...undelivered,
        reason: 'provider_refused',
        error: 'no active turn to steer',
      },
      { ...message('m2'), ...undelivered, reason: 'turn_ended' },
    ]);
  });

  test('one for another attempt is never delivered, and one left when the step ends says so', async () => {
    const h = harness();
    await h.request('stale', { attemptId: 'attempt-0' });
    const pass = h.messenger.openPass();
    await pass.takeOperatorMessages();
    const live = session(pass);
    await live.close();
    await h.request('late');
    await endOperatorMessages(h.options);
    await endOperatorMessages(h.options);
    expect(live.texts).toEqual([]);
    expect(h.operatorEvents().filter(data => data?.state !== 'requested')).toEqual([
      expect.objectContaining({
        messageId: 'stale',
        state: 'not_delivered',
        reason: 'step_ended',
      }),
      expect.objectContaining({ messageId: 'late', state: 'not_delivered', reason: 'step_ended' }),
    ]);
  });
});
