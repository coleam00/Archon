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
const consoleError = spyOn(console, 'error').mockImplementation(() => {});
beforeEach(async () => {
  process.env.SLACK_BOT_TOKEN = 'bot';
  process.env.SLACK_APP_TOKEN = 'app';
  slack = new StubSlack();
  adapter = new SlackAdapter(() => slack.asApp());
  plugin = new SlackPlugin(adapter);
  runAction = mock(async () => ({
    status: 'done',
    result: { kind: 'approved', type: 'approval_gate', resumed: true },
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
async function approval(): Promise<void> {
  await plugin.onRunEvent({
    type: 'approval_pending',
    runId: 'run',
    nodeId: 'review',
    pauseId: 'pause',
    message: 'Ship?',
    decisions: [{ id: 'ship', label: 'Ship it' }],
  });
}
async function click(action_id: string, value?: string): Promise<void> {
  const handler = slack.actions.find(action => action.pattern.test(action_id));
  if (!handler) throw new Error('missing action');
  await handler.handler({
    ack: async () => {},
    body: {
      user: { id: 'U1' },
      channel: { id: 'C1' },
      message: { ts: 'msg-2' },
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
test('approval renders host-supplied decisions and exact gate identity', async () => {
  await started();
  await approval();
  expect(rendered()).toContain('Workflow paused');
  expect(JSON.stringify(slack.posts[1])).toContain('Ship it');
  await click(
    'respond:0',
    JSON.stringify({ runId: 'run', nodeId: 'review', pauseId: 'pause', decision: 'ship' })
  );
  expect(runAction).toHaveBeenCalledWith({
    action: 'respond',
    runId: 'run',
    sender: { platformUserId: 'U1' },
    response: { nodeId: 'review', pauseId: 'pause', decision: 'ship' },
  });
  expect(rendered()).toContain('Selected ship');
  expect(rendered()).toContain('workflow resumed');
  expect(rendered()).toContain('Ship?');
});
test('a long prompt is cut so the settled card keeps the refusal reason within Slack limits', async () => {
  await started();
  const prompt = 'x'.repeat(2830);
  await plugin.onRunEvent({
    type: 'approval_pending',
    runId: 'run',
    nodeId: 'review',
    pauseId: 'pause',
    message: prompt,
    decisions: [{ id: 'ship', label: 'Ship it' }],
  });
  const reason =
    "Item 'issue-6824' is held by run 3f2b1c9e-7a4d-4c1e-9b2a-5d6e7f8a9b0c of workflow 'archon-fix-github-issue'.";
  runAction.mockResolvedValueOnce({
    status: 'done',
    result: {
      kind: 'approved',
      type: 'approval_gate',
      resumed: false,
      refusal: { kind: 'item_held', message: reason },
    },
  });
  await click(
    'respond:0',
    JSON.stringify({ runId: 'run', nodeId: 'review', pauseId: 'pause', decision: 'ship' })
  );
  const settled = slack.updates.at(-1);
  expect(JSON.stringify(settled)).toContain(reason);
  const sections = (settled && 'blocks' in settled ? (settled.blocks ?? []) : []).flatMap(block =>
    block.type === 'section' && 'text' in block && block.text ? [block.text.text] : []
  );
  expect(sections.length).toBeGreaterThan(0);
  for (const text of sections) expect(text.length).toBeLessThanOrEqual(3000);
});

test('legacy action IDs with colon-containing node IDs remain usable', async () => {
  await started();
  await click('approve:run:parent:review');
  expect(runAction.mock.calls[0]?.[0]).toMatchObject({
    response: { decision: 'approve', nodeId: 'parent:review' },
  });
});
test('invalid button values never dispatch an action', async () => {
  for (const value of [
    '{',
    JSON.stringify({ runId: 'run' }),
    JSON.stringify({ runId: 'run', decision: 5 }),
  ])
    await click('respond:0', value);
  expect(runAction).not.toHaveBeenCalled();
});
for (const status of ['completed', 'failed', 'cancelled'] as const) {
  test(`${status} removes controls, closes approvals, shows final facts and marks its trigger`, async () => {
    await started();
    await approval();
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
    expect(rendered()).toContain('approval closed');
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
  { status: 'refused', message: 'No owner answered', abandonHint: 'archon workflow abandon run' },
] satisfies ChatRunActionResponse[]) {
  for (const action of ['cancel:run', 'respond:0']) {
    test(`${action} renders host ${response.status} without editing controls`, async () => {
      await started();
      runAction.mockResolvedValue(response);
      await click(
        action,
        action === 'respond:0'
          ? JSON.stringify({ runId: 'run', nodeId: 'review', decision: 'ship' })
          : undefined
      );
      expect(runAction).toHaveBeenCalledTimes(1);
      expect(slack.updates).toHaveLength(0);
      if (response.status === 'rejected') {
        expect(slack.ephemerals).toHaveLength(0);
        expect(slack.posts).toHaveLength(1);
      }
      if (response.status === 'forbidden')
        expect(slack.ephemerals[0]).toMatchObject({
          text: expect.stringContaining(response.message),
        });
      if (response.status === 'refused')
        expect(JSON.stringify(slack.posts)).toContain(response.abandonHint);
    });
  }
}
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
test('cancel renders cooperative cleanup warnings', async () => {
  await started();
  runAction.mockResolvedValue({
    status: 'done',
    result: {
      kind: 'cooperative',
      cancelled: true,
      cleanupWarnings: ['Possible untracked background work. Inspect checkout processes.'],
    },
  });
  await click('cancel:run');
  expect(JSON.stringify(slack.posts)).toContain(
    'Possible untracked background work. Inspect checkout processes.'
  );
});
test('cancel after terminal uses clicked message as the fallback target', async () => {
  await started();
  await plugin.onRunEvent({ type: 'terminal', runId: 'run', status: 'completed' });
  runAction.mockResolvedValue({
    status: 'done',
    result: { kind: 'cooperative', cancelled: false },
  });
  await click('cancel:run');
  expect(slack.posts.at(-1)).toMatchObject({
    channel: 'C1',
    thread_ts: 'msg-2',
    text: expect.stringContaining('already finished'),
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

test('gate notes retain resume and rejection distinctions', () => {
  const results: RunActionResult[] = [
    { kind: 'approved', type: 'approval_gate', resumed: true },
    { kind: 'approved', type: 'interactive_loop', resumed: true },
    { kind: 'approved', type: 'approval_gate', resumed: false },
    { kind: 'approved', type: 'approval_gate', resumed: false, waitingForCapacity: true },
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
    {
      kind: 'rejected',
      cancelled: false,
      maxAttemptsReached: false,
      writeBack: false,
      newMode: false,
      resumed: false,
      waitingForCapacity: true,
    },
    {
      kind: 'rejected',
      cancelled: true,
      maxAttemptsReached: true,
      writeBack: false,
      newMode: false,
      resumed: false,
    },
    {
      kind: 'rejected',
      cancelled: true,
      maxAttemptsReached: false,
      writeBack: false,
      newMode: false,
      resumed: false,
      cleanupWarnings: ['Container reclaim failed.'],
    },
    {
      kind: 'rejected',
      cancelled: false,
      maxAttemptsReached: false,
      writeBack: true,
      newMode: false,
      resumed: true,
    },
    {
      kind: 'rejected',
      cancelled: false,
      maxAttemptsReached: false,
      writeBack: false,
      newMode: true,
      resumed: true,
    },
  ];
  expect(results.map(resolutionNote)).toEqual([
    'workflow resumed',
    expect.stringContaining('otherwise the loop runs another iteration'),
    expect.stringContaining('resume was not accepted'),
    expect.stringContaining('waiting for capacity'),
    expect.stringContaining('waiting for capacity'),
    expect.stringContaining('resume was not accepted'),
    "not resumed: Item 'issue-7' is held by run holder.",
    expect.stringContaining('waiting for capacity'),
    'cancelled — max reject attempts reached',
    'cancelled — warning: Container reclaim failed.',
    'recorded — workflow resumed to discard the container changes',
    'recorded — workflow resumed',
  ]);
});

test('a terminal event closes an approval whose Slack post was still pending on arrival', async () => {
  await started();
  let release = (): void => {};
  slack.postBarrier = new Promise<void>(resolve => {
    release = resolve;
  });
  const posting = approval();
  const terminal = plugin.onRunEvent({ type: 'terminal', runId: 'run', status: 'cancelled' });
  await Promise.resolve();
  release();
  await Promise.all([posting, terminal]);
  const closed = slack.updates.find(update => update.ts === 'msg-2');
  expect(closed).toMatchObject({ text: expect.stringContaining('Approval closed') });
  expect(JSON.stringify(closed)).not.toContain('respond:0');
});

for (const status of ['completed', 'failed', 'cancelled', 'paused'] as const) {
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
    const final =
      status === 'paused'
        ? approval()
        : plugin.onRunEvent({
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
    if (status !== 'paused') {
      expect(JSON.stringify(slack.updates.at(-1))).not.toContain('cancel:run');
      expect(JSON.stringify(slack.updates.at(-1))).toContain('0.2500');
    }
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

test('approval delivery recovery survives paused edits and clears after resume', async () => {
  await started();
  slack.failPost = new Error('private SDK details');
  await approval();
  expect(slack.updates).toHaveLength(2);
  expect(JSON.stringify(slack.updates[0])).toContain('Workflow paused');
  const update = slack.updates.at(-1);
  expect(update?.ts).toBe('msg-1');
  const text = update && 'text' in update ? update.text : undefined;
  expect(text).toContain('Approval card could not be delivered');
  expect(text).toContain('archon workflow attention run');
  expect(text).toContain('Web UI');
  expect(JSON.stringify(update)).toContain('Approval card could not be delivered');
  expect(JSON.stringify(update)).not.toContain('private SDK details');

  async function nodeUpdate(state: 'completed' | 'running'): Promise<void> {
    const original = slack.client.chat.update;
    const updated = new Promise<void>(resolve => {
      spyOn(slack.client.chat, 'update').mockImplementationOnce(async args => {
        const result = await original(args);
        resolve();
        return result;
      });
    });
    await nodeEvents({
      type: 'node_state',
      runId: 'run',
      nodeId: 'work',
      nodeName: 'Work',
      state,
    });
    await updated;
  }

  await nodeUpdate('completed');
  expect(slack.updates).toHaveLength(3);
  expect(slack.updates.at(-1)?.ts).toBe('msg-1');
  const paused = JSON.stringify(slack.updates.at(-1));
  expect(paused).toContain('Workflow paused');
  expect(paused).toContain('Approval card could not be delivered');
  expect(paused).toContain('archon workflow attention run');

  await nodeUpdate('running');
  expect(slack.updates).toHaveLength(4);
  const resumed = JSON.stringify(slack.updates.at(-1));
  expect(resumed).toContain('Workflow running');
  expect(resumed).not.toContain('Approval card could not be delivered');

  await approval();
  expect(slack.posts).toHaveLength(2);
  const nextApproval = JSON.stringify(slack.updates.at(-1));
  expect(nextApproval).toContain('Workflow paused');
  expect(nextApproval).not.toContain('Approval card could not be delivered');
});

for (const [cause, setup] of [
  ['the recovery status edit fails', async () => started()],
  [
    'no status message exists',
    async () => {
      slack.failPost = new Error('private SDK details');
      await started().catch(() => undefined);
    },
  ],
] as const) {
  test(`an undeliverable approval names its run for the operator when ${cause}`, async () => {
    await setup();
    slack.failPost = new Error('private SDK details');
    slack.failUpdate = new Error('private SDK details');
    consoleError.mockClear();
    await approval();
    const logs = consoleError.mock.calls.map(([line]) => String(line));
    expect(logs.map(line => JSON.parse(line))).toContainEqual({
      err: { name: 'Error' },
      platform: 'slack',
      operation: 'slack.bridge_approval_undelivered',
      runId: 'run',
    });
    expect(logs.join('\n')).not.toMatch(/private SDK details|U1|C1|Alice/);
  });
}

test('child card and refused approve preserve host-rendered guidance', async () => {
  await started();
  const message = 'Review the child: `archon workflow attention child-full-id`';
  await plugin.onRunEvent({
    type: 'approval_pending',
    runId: 'run',
    nodeId: 'sub',
    pauseId: 'pause',
    message,
    decisions: [{ id: 'approve' }, { id: 'reject' }],
  });
  const card = slack.posts.at(-1);
  expect(card && 'text' in card ? card.text : undefined).toContain(
    'archon workflow attention child-full-id'
  );
  expect(JSON.stringify(card && 'blocks' in card ? card.blocks : undefined)).toContain(
    'archon workflow attention child-full-id'
  );
  const updates = slack.updates.length;
  runAction.mockResolvedValue({ status: 'refused', message });
  await click(
    'respond:0',
    JSON.stringify({ runId: 'run', nodeId: 'sub', pauseId: 'pause', decision: 'approve' })
  );
  const note = slack.posts.at(-1);
  expect(note && 'text' in note ? note.text : undefined).toContain(
    'archon workflow attention child-full-id'
  );
  expect(note && 'text' in note ? note.text : undefined).not.toContain('Could not record');
  expect(slack.updates).toHaveLength(updates);
});

test('cancel cascade guidance names the CLI command', async () => {
  await started();
  runAction.mockResolvedValue({
    status: 'done',
    result: { kind: 'stopped', pid: 123, cascadeFailures: 2, blockedParentRunId: null },
  });
  await click('cancel:run');
  expect(slack.posts.at(-1)).toMatchObject({
    text: "Stopped the run's live owner process (pid 123), then cancelled the run.\n:warning: 2 sub-run(s) could not be cancelled and may still be running — check `archon workflow status`.",
  });
});

test("an approval card shows the host's answer lines in its blocks and its text", async () => {
  await started();
  const answerLines = [
    'Ship it (ship): `archon workflow answer --ref run:pause --choose ship [--text <text>]`',
    'hold: `archon workflow answer --ref run:pause --choose hold [--text <text>]`',
  ];
  await plugin.onRunEvent({
    type: 'approval_pending',
    runId: 'run',
    nodeId: 'review',
    pauseId: 'pause',
    message: 'Ship?',
    decisions: [{ id: 'ship', label: 'Ship it' }, { id: 'hold' }],
    answerLines,
  });
  const card = slack.posts.at(-1);
  const text = card && 'text' in card ? card.text : undefined;
  const blocks = JSON.stringify(card && 'blocks' in card ? card.blocks : []);
  for (const line of answerLines) {
    expect(text).toContain(line);
    expect(blocks).toContain(JSON.stringify(line).slice(1, -1));
  }
});
