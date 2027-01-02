import { afterEach, beforeEach, expect, jest, mock, spyOn, test } from 'bun:test';
import type { BlockButtonAction, ButtonAction } from '@slack/bolt';
import type { ChatContext, ChatRunActionResponse, RunActionResult } from '@archon/chat-contract';
import { SlackAdapter } from './adapter';
import { SlackPlugin } from './plugin';
import { resolutionNote } from './workflow-bridge';
import { StubSlack } from './test/slack';

let slack: StubSlack;
let adapter: SlackAdapter;
let plugin: SlackPlugin;
let runAction: ReturnType<typeof mock<ChatContext['runAction']>>;
const saved = { bot: process.env.SLACK_BOT_TOKEN, app: process.env.SLACK_APP_TOKEN };
spyOn(console, 'error').mockImplementation(() => {});
beforeEach(async () => {
  process.env.SLACK_BOT_TOKEN = 'bot';
  process.env.SLACK_APP_TOKEN = 'app';
  slack = new StubSlack();
  adapter = new SlackAdapter(() => slack.asApp());
  plugin = new SlackPlugin(adapter);
  runAction = mock(async () => ({
    status: 'done',
    result: { kind: 'answered', resumed: true },
  }));
  await plugin.start({ inbound: async () => ({ status: 'accepted' }), runAction });
  await adapter.receive({ channel: 'C1', ts: '1', user: 'U1', text: 'run' });
});
afterEach(async () => {
  await plugin.stop();
  if (saved.bot === undefined) delete process.env.SLACK_BOT_TOKEN;
  else process.env.SLACK_BOT_TOKEN = saved.bot;
  if (saved.app === undefined) delete process.env.SLACK_APP_TOKEN;
  else process.env.SLACK_APP_TOKEN = saved.app;
});
async function started(runId = 'run', triggerMessageId = '1'): Promise<void> {
  await plugin.onRunEvent({
    type: 'workflow_started',
    runId,
    workflowName: 'assist',
    conversationId: 'C1:1',
    triggerMessageId,
  });
}
async function click(action_id: string, value?: string): Promise<void> {
  const handler = slack.actions.find(action => action.pattern.test(action_id));
  if (!handler) throw new Error('missing action');
  // The progress message is a reply in the thread of the message that started the run.
  const message: { ts: string; thread_ts?: string } = { ts: 'msg-2', thread_ts: '1' };
  await handler.handler({
    ack: async () => {},
    body: {
      user: { id: 'U1' },
      channel: { id: 'C1' },
      message,
    } as BlockButtonAction,
    action: { type: 'button', action_id, value } as ButtonAction,
  });
}
function rendered(): string {
  return JSON.stringify(slack.updates);
}
/**
 * Delivers node events under fake timers, then fires the 500 ms status-edit debounce they
 * scheduled at once. Real timers return before the edit runs.
 */
async function nodeEvents(...events: Parameters<SlackPlugin['onRunEvent']>[0][]): Promise<number> {
  jest.useFakeTimers();
  try {
    for (const event of events) await plugin.onRunEvent(event);
    const editsBeforeDebounce = slack.updates.length;
    jest.advanceTimersByTime(500);
    return editsBeforeDebounce;
  } finally {
    jest.useRealTimers();
  }
}

test('started runs react to their trigger and post a threaded status with cancel', async () => {
  await started();
  expect(slack.added).toEqual([{ channel: 'C1', timestamp: '1', name: 'arrows_counterclockwise' }]);
  expect(slack.posts[0]).toMatchObject({
    channel: 'C1',
    thread_ts: '1',
    text: expect.stringContaining('assist'),
  });
  expect(JSON.stringify(slack.posts)).toContain('cancel:run');
});
test('host-owned conversations render after restart without an in-memory trigger', async () => {
  await plugin.onRunEvent({
    type: 'workflow_started',
    runId: 'run',
    workflowName: 'assist',
    conversationId: 'C2:2',
  });
  expect(slack.posts[0]).toMatchObject({ channel: 'C2', thread_ts: '2' });
  expect(slack.added).toHaveLength(0);
});
test('node bursts debounce status edits and preserve node arrival order', async () => {
  await started();
  const editsBeforeDebounce = await nodeEvents(
    ...(['running', 'completed'] as const).map(state => ({
      type: 'node_state' as const,
      runId: 'run',
      nodeId: 'plan',
      nodeName: 'plan',
      state,
      durationMs: 4000,
    })),
    {
      type: 'node_state',
      runId: 'run',
      nodeId: 'apply',
      nodeName: 'apply',
      state: 'failed',
      error: 'boom',
    }
  );
  expect(editsBeforeDebounce).toBe(0);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(slack.updates).toHaveLength(1);
  expect(rendered()).toContain('4s');
  expect(rendered()).toContain('boom');
  expect(rendered().indexOf('plan')).toBeLessThan(rendered().indexOf('apply'));
});
for (const status of ['completed', 'failed', 'cancelled'] as const) {
  test(`${status} removes controls, shows final facts and marks its trigger`, async () => {
    await started();
    await plugin.onRunEvent({
      type: 'node_state',
      runId: 'run',
      nodeId: 'review',
      nodeName: 'review',
      state: 'running',
    });
    await plugin.onRunEvent({
      type: 'terminal',
      runId: 'run',
      status,
      authoredOutcome: 'failed',
      totalCostUsd: 0.0234,
      error: status === 'completed' ? undefined : 'reason',
    });
    expect(rendered()).toContain('Authored outcome');
    expect(rendered()).toContain('0.0234');
    expect(JSON.stringify(slack.updates.slice(-2))).not.toContain('cancel:run');
    expect(slack.removed[0]?.name).toBe('arrows_counterclockwise');
    if (status === 'completed')
      expect(slack.added.map(reaction => reaction.name)).toContain('white_check_mark');
    expect(slack.added.map(reaction => reaction.name)).toContain('x');
  });
}
// One thread, two runs from two messages: each run's reactions mark the message that started
// it, and a resumed run keeps its first trigger.
test('each run marks the message that started it', async () => {
  await started('run-1', '10');
  await started('run-2', '20');
  await plugin.onRunEvent({
    type: 'workflow_started',
    runId: 'run-1',
    workflowName: 'assist',
    conversationId: 'C1:1',
  });
  await plugin.onRunEvent({ type: 'terminal', runId: 'run-1', status: 'completed' });
  await plugin.onRunEvent({ type: 'terminal', runId: 'run-2', status: 'failed', error: 'no' });
  const marks = (list: { name: string; timestamp?: string }[]) =>
    list.map(reaction => `${reaction.timestamp}:${reaction.name}`);
  expect(marks(slack.added)).toEqual([
    '10:arrows_counterclockwise',
    '20:arrows_counterclockwise',
    '10:arrows_counterclockwise',
    '10:white_check_mark',
    '20:x',
  ]);
  expect(marks(slack.removed)).toEqual([
    '10:arrows_counterclockwise',
    '20:arrows_counterclockwise',
  ]);
});
test('event rendering preserves emission order through a slow initial post', async () => {
  let release = (): void => {};
  slack.postBarrier = new Promise<void>(resolve => {
    release = resolve;
  });
  const beginning = started();
  const ending = plugin.onRunEvent({ type: 'terminal', runId: 'run', status: 'completed' });
  await Promise.resolve();
  release();
  await Promise.all([beginning, ending]);
  expect(rendered()).toContain('Workflow completed');
});
test('renderer failures do not poison subsequent events', async () => {
  slack.failPost = new Error('fixture failure');
  await expect(started()).rejects.toThrow('fixture failure');
  await started();
  await plugin.onRunEvent({ type: 'terminal', runId: 'run', status: 'completed' });
  expect(rendered()).toContain('Workflow completed');
});
for (const response of [
  { status: 'rejected', reason: 'not_allowed' },
  { status: 'forbidden', message: 'Only the starter or an admin' },
  {
    status: 'refused',
    message: 'No owner answered',
    abandonHint: 'archon workflow abandon --run run',
  },
] satisfies ChatRunActionResponse[]) {
  for (const action of ['cancel:run']) {
    test(`${action} renders host ${response.status} without editing controls`, async () => {
      await started();
      runAction.mockResolvedValue(response);
      await click(action);
      expect(runAction).toHaveBeenCalledTimes(1);
      expect(slack.updates).toHaveLength(0);
      expect(slack.posts).toHaveLength(1);
      if (response.status === 'rejected') {
        expect(slack.ephemerals).toHaveLength(0);
        return;
      }
      expect(slack.ephemerals).toEqual([
        expect.objectContaining({
          channel: 'C1',
          user: 'U1',
          thread_ts: '1',
          text: expect.stringContaining(response.message),
        }),
      ]);
      if (response.status === 'refused')
        expect(JSON.stringify(slack.ephemerals)).toContain(response.abandonHint);
    });
  }
}
test('a refused cancel stays out of the thread when Slack cannot show it privately', async () => {
  await started();
  runAction.mockResolvedValue({ status: 'refused', message: 'No owner answered' });
  const shown = spyOn(slack.client.chat, 'postEphemeral').mockRejectedValueOnce(
    new Error('user_not_in_channel')
  );
  await click('cancel:run');
  expect(shown).toHaveBeenCalledTimes(1);
  expect(slack.posts).toHaveLength(1);
});
test('cancel renders stopped-owner cleanup and cascade facts', async () => {
  await started();
  runAction.mockResolvedValue({
    status: 'done',
    result: {
      kind: 'stopped',
      pid: 123,
      cleanupWarnings: ['cleanup failed'],
      cascadeFailures: 2,
      blockedParentRunId: 'parent',
    },
  });
  await click('cancel:run');
  const notes = JSON.stringify(slack.posts);
  expect(notes).toContain('pid 123');
  expect(notes).toContain('cleanup failed');
  expect(notes).toContain('2 sub-run');
  expect(notes).toContain('parent');
});
test('cancel says the run is stopping, what it could not release, and the sub-runs it could not reach', async () => {
  await started();
  runAction.mockResolvedValue({
    status: 'done',
    result: { kind: 'stopping', cleanupWarnings: ['images kept'], cascadeFailures: 2 },
  });
  await click('cancel:run');
  expect(JSON.stringify(slack.posts)).toContain('Stopping run');
  expect(JSON.stringify(slack.posts)).toContain('images kept');
  expect(JSON.stringify(slack.posts)).toContain('2 sub-run');
});
test('cancel after terminal uses clicked message as the fallback target', async () => {
  await started();
  await plugin.onRunEvent({ type: 'terminal', runId: 'run', status: 'completed' });
  runAction.mockResolvedValue({
    status: 'done',
    result: { kind: 'stopping', cascadeFailures: 0 },
  });
  await click('cancel:run');
  expect(slack.posts.at(-1)).toMatchObject({
    channel: 'C1',
    thread_ts: 'msg-2',
    text: expect.stringContaining('Stopping run'),
  });
});
test('action RPC failure gives a generic note', async () => {
  await started();
  runAction.mockRejectedValue(new Error('database private details'));
  await click('cancel:run');
  expect(JSON.stringify(slack.posts)).toContain('Could not cancel');
  expect(JSON.stringify(slack.posts)).not.toContain('private details');
});
test('a named outcome is shown without an outcome reaction', async () => {
  await started();
  await plugin.onRunEvent({
    type: 'terminal',
    runId: 'run',
    status: 'completed',
    completedOutcome: 'built',
  });
  expect(rendered()).toContain('built');
  expect(slack.added.map(reaction => reaction.name)).toEqual([
    'arrows_counterclockwise',
    'white_check_mark',
  ]);
});

test.each([
  [
    'a named outcome unavailable is shown as its value',
    { completedOutcome: 'unavailable' },
    '`unavailable`',
  ],
  [
    'a legacy unavailable outcome is a read failure',
    { authoredOutcome: 'unavailable' },
    'failed to read persisted run',
  ],
] as const)('%s', async (_, fields, expected) => {
  await started();
  await plugin.onRunEvent({ type: 'terminal', runId: 'run', status: 'completed', ...fields });
  expect(rendered()).toContain(expected);
  if ('completedOutcome' in fields) expect(rendered()).not.toContain('failed to read');
});

test('a run with no declared outcome shows no outcome', async () => {
  await started();
  await plugin.onRunEvent({ type: 'terminal', runId: 'run', status: 'completed' });
  expect(rendered()).not.toContain('Authored outcome');
  expect(rendered()).not.toContain('authored outcome');
});

test('prior-success replay preserves completed duration and suspended nodes stay running', async () => {
  await started();
  await plugin.onRunEvent({
    type: 'node_state',
    runId: 'run',
    nodeId: 'plan',
    nodeName: 'plan',
    state: 'completed',
    durationMs: 4000,
  });
  await plugin.onRunEvent({
    type: 'node_state',
    runId: 'run',
    nodeId: 'plan',
    nodeName: 'plan',
    state: 'completed',
  });
  await plugin.onRunEvent({
    type: 'node_state',
    runId: 'run',
    nodeId: 'review',
    nodeName: 'review',
    state: 'running',
  });
  await plugin.onRunEvent({ type: 'terminal', runId: 'run', status: 'completed' });
  expect(rendered()).toContain('4s');
  expect(rendered()).toContain(':hourglass_flowing_sand: `review`');
});

test('answer and resume notes say whether the run continued, and why not', () => {
  const results: RunActionResult[] = [
    { kind: 'answered', resumed: true },
    { kind: 'answered', resumed: false },
    {
      kind: 'answered',
      resumed: false,
      waitingForCapacity: true,
      refusal: { kind: 'resource_busy', message: 'busy' },
    },
    { kind: 'resumed', resumed: false },
    {
      kind: 'resumed',
      resumed: false,
      refusal: { kind: 'item_held', message: "Item 'issue-7' is held by run holder." },
    },
  ];
  expect(results.map(resolutionNote)).toEqual([
    'workflow resumed',
    expect.stringContaining('recorded — resume was not accepted'),
    expect.stringContaining('recorded — waiting for capacity'),
    expect.stringContaining('resume was not accepted'),
    "not resumed: Item 'issue-7' is held by run holder.",
  ]);
});

for (const status of ['completed', 'failed', 'cancelled'] as const) {
  test(`a delayed running edit completes before the ${status} edit`, async () => {
    await started();
    let release = (): void => {};
    let began = (): void => {};
    const barrier = new Promise<void>(resolve => {
      release = resolve;
    });
    const updating = new Promise<void>(resolve => {
      began = resolve;
    });
    const original = slack.client.chat.update;
    spyOn(slack.client.chat, 'update').mockImplementationOnce(async args => {
      began();
      await barrier;
      return original(args);
    });
    await nodeEvents({
      type: 'node_state',
      runId: 'run',
      nodeId: 'work',
      nodeName: 'Work',
      state: 'running',
    });
    await updating;
    const final = plugin.onRunEvent({
      type: 'terminal',
      runId: 'run',
      status,
      totalCostUsd: 0.25,
      error: 'reason',
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(slack.updates).toHaveLength(0);
    } finally {
      release();
      await final;
    }
    const last = slack.updates.at(-1);
    expect(last && 'text' in last ? last.text : undefined).toContain(status);
    expect(JSON.stringify(slack.updates.at(-1))).not.toContain('cancel:run');
    expect(JSON.stringify(slack.updates.at(-1))).toContain('0.2500');
  });
}

test('stop drains a timer-triggered Slack edit before stopping the client', async () => {
  await started();
  let release = (): void => {};
  let began = (): void => {};
  const barrier = new Promise<void>(resolve => {
    release = resolve;
  });
  const updating = new Promise<void>(resolve => {
    began = resolve;
  });
  const original = slack.client.chat.update;
  spyOn(slack.client.chat, 'update').mockImplementationOnce(async args => {
    began();
    await barrier;
    return original(args);
  });
  await nodeEvents({
    type: 'node_state',
    runId: 'run',
    nodeId: 'work',
    nodeName: 'Work',
    state: 'running',
  });
  await updating;
  const stopping = plugin.stop();
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(slack.stopped).toBe(false);
  } finally {
    release();
    await stopping;
  }
  expect(slack.updates).toHaveLength(1);
  expect(slack.stopped).toBe(true);
});

test('cancel cascade guidance names the CLI command', async () => {
  await started();
  runAction.mockResolvedValue({
    status: 'done',
    result: { kind: 'stopped', pid: 123, cascadeFailures: 2, blockedParentRunId: null },
  });
  await click('cancel:run');
  expect(slack.posts.at(-1)).toMatchObject({
    text: "Stopped the run's live owner process (pid 123), then cancelled the run.\n:warning: 2 sub-run(s) could not be cancelled and may still be running; check `archon workflow status`.",
  });
});
