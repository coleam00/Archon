import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { BlockAction, types } from '@slack/bolt';
import type {
  ChatAttentionNotice,
  ChatContext,
  ChatRunActionResponse,
} from '@archon/chat-contract';
import { SlackAdapter } from './adapter';
import { buildComposeView } from './blocks';
import { SlackPlugin } from './plugin';
import { StubSlack } from './test/slack';

let slack: StubSlack;
let plugin: SlackPlugin;
let runAction: ReturnType<typeof mock<ChatContext['runAction']>>;
const saved = { bot: process.env.SLACK_BOT_TOKEN, app: process.env.SLACK_APP_TOKEN };
spyOn(console, 'error').mockImplementation(() => {});
beforeEach(async () => {
  process.env.SLACK_BOT_TOKEN = 'bot';
  process.env.SLACK_APP_TOKEN = 'app';
  slack = new StubSlack();
  plugin = new SlackPlugin(new SlackAdapter(() => slack.asApp()));
  runAction = mock(async () => ({
    status: 'done',
    result: { kind: 'answered', resumed: true },
  }));
  await plugin.start({ inbound: async () => ({ status: 'accepted' }), runAction });
});
afterEach(async () => {
  await plugin.stop();
  if (saved.bot === undefined) delete process.env.SLACK_BOT_TOKEN;
  else process.env.SLACK_BOT_TOKEN = saved.bot;
  if (saved.app === undefined) delete process.env.SLACK_APP_TOKEN;
  else process.env.SLACK_APP_TOKEN = saved.app;
});

const paused = {
  runId: 'run-1',
  workflowName: 'deploy',
  nodeId: 'ask',
  pauseId: 'p1',
  ref: 'run-1:p1',
};
type WaitNotice = Extract<ChatAttentionNotice, { type: 'attention' }>;
function wait(form: WaitNotice['form'], options: WaitNotice['options'] = []): WaitNotice {
  return { type: 'attention', ...paused, message: 'Which region?', form, options };
}
async function notify(notice: ChatAttentionNotice, destination = 'C9'): Promise<string> {
  const { conversationId } = await plugin.attentionNotice({ destination, notice });
  if (!conversationId) throw new Error('notice opened no conversation');
  return conversationId;
}
function blocksOf(index: number): (types.KnownBlock | types.Block)[] {
  const post = slack.posts.at(index);
  return post && 'blocks' in post && post.blocks ? post.blocks : [];
}
function buttons(): types.Button[] {
  return blocksOf(-1).flatMap(block =>
    block.type === 'actions' && 'elements' in block
      ? (block.elements as types.ActionsBlockElement[]).filter(
          (element): element is types.Button => element.type === 'button'
        )
      : []
  );
}
function button(label: string): types.Button {
  const found = buttons().find(element => element.text.text === label);
  if (!found) throw new Error(`no ${label} button`);
  return found;
}
async function click(
  control: types.Button,
  state?: BlockAction['state'],
  user = 'U1',
  message: { ts: string; thread_ts?: string } = { ts: 'msg-1' }
): Promise<void> {
  const handler = slack.actions.find(entry => entry.pattern.test(control.action_id ?? ''));
  if (!handler) throw new Error('missing action handler');
  await handler.handler({
    ack: async () => {},
    body: {
      user: { id: user },
      channel: { id: 'C9' },
      message,
      trigger_id: 'trigger',
      state,
    } as BlockAction,
    action: { type: 'button', action_id: control.action_id, value: control.value } as never,
  });
}
/** Submits the opened form, or one never opened with `metadata`, under the ids the form itself carries. */
async function submit(text: string, metadata?: string): Promise<void> {
  const view = metadata === undefined ? slack.opened.at(-1)?.view : buildComposeView(metadata);
  if (view?.type !== 'modal') throw new Error('no open answer form');
  const handler = slack.views.get(view.callback_id ?? '');
  if (!handler) throw new Error('no handler for the answer form');
  const input = view.blocks.find((block): block is types.InputBlock => block.type === 'input');
  if (!input?.block_id || !input.element.action_id) throw new Error('no input in the answer form');
  const submitted = {
    private_metadata: view.private_metadata,
    state: { values: { [input.block_id]: { [input.element.action_id]: { value: text } } } },
  } as never;
  await handler({
    ack: async () => {},
    body: { user: { id: 'U1' }, view: submitted } as never,
    view: submitted,
  });
}
function sent(): unknown {
  return runAction.mock.calls.at(-1)?.[0];
}

test('a stall posts the node and its open tools without controls', async () => {
  await plugin.attentionNotice({
    destination: 'C9:thread',
    notice: {
      type: 'stalled',
      runId: 'run-1',
      workflowName: 'deploy',
      nodeId: 'inspect',
      quietSince: '2026-12-07T02:36:00.000Z',
      tools: ['shell', 'web_search'],
    },
  });
  expect(slack.posts[0]).toMatchObject({ channel: 'C9', thread_ts: 'thread' });
  const shown = JSON.stringify(blocksOf(0));
  for (const fact of ['deploy', '`inspect`', '`shell`, `web_search`', 'end-turn --run run-1'])
    expect(shown).toContain(fact);
  expect(buttons()).toEqual([]);
});

test('a message wait answers its text through a modal', async () => {
  await notify(wait('message'));
  await click(button('Answer'));
  await submit('eu-west-1');
  expect(sent()).toEqual({
    action: 'answer',
    ref: 'run-1:p1',
    sender: { platformUserId: 'U1' },
    choose: [],
    text: 'eu-west-1',
  });
});

for (const form of ['approval', 'select'] as const) {
  test(`a ${form} wait chooses one option per button`, async () => {
    await notify(
      wait(
        form,
        form === 'approval'
          ? [{ id: 'approve' }, { id: 'reject' }]
          : [
              { id: 'eu', label: 'Europe' },
              { id: 'us', label: 'United States' },
            ]
      )
    );
    const label = form === 'approval' ? 'Reject' : 'Europe';
    await click(button(label));
    expect(sent()).toMatchObject({
      action: 'answer',
      ref: 'run-1:p1',
      choose: [form === 'approval' ? 'reject' : 'eu'],
    });
    expect(buttons().some(element => element.action_id === 'cancel:run-1')).toBe(true);
  });
}

test('Other opens the answer form and sends its text with the choice', async () => {
  await notify({ ...wait('select', [{ id: 'eu' }]), other: { id: 'other', label: 'Other' } });
  await click(button('Other'));
  expect(slack.opened).toHaveLength(1);
  expect(runAction).not.toHaveBeenCalled();
  await submit('Use both regions');
  expect(sent()).toMatchObject({
    action: 'answer',
    ref: 'run-1:p1',
    choose: ['other'],
    text: 'Use both regions',
  });
});

test('an empty Other in a thread reaches the host, whose refusal only the member sees there', async () => {
  await notify({ ...wait('select', [{ id: 'eu' }]), other: { id: 'other', label: 'Other' } });
  await click(button('Other'), undefined, 'U1', { ts: 'msg-1', thread_ts: '100.1' });
  // Slack blocks an empty submit of an input that is not optional.
  expect(slack.opened.at(-1)?.view.blocks).toMatchObject([{ type: 'input', optional: true }]);
  runAction.mockResolvedValueOnce({ status: 'refused', message: 'the host says why' });
  await submit('');
  expect(sent()).toMatchObject({ choose: ['other'], text: '' });
  expect(slack.ephemerals).toEqual([
    expect.objectContaining({
      channel: 'C9',
      user: 'U1',
      thread_ts: '100.1',
      text: expect.stringContaining('the host says why'),
    }),
  ]);
  expect(slack.posts).toHaveLength(1);
  expect(slack.updates).toEqual([]);
});

test('a multi-select wait submits every picked option', async () => {
  await notify(wait('multi_select', [{ id: 'eu' }, { id: 'us' }, { id: 'ap' }]));
  const picked = {
    type: 'multi_static_select',
    selected_options: [
      { text: { type: 'plain_text' as const, text: 'eu' }, value: 'eu' },
      { text: { type: 'plain_text' as const, text: 'ap' }, value: 'ap' },
    ],
  };
  await click(button('Submit'), { values: { 'attention:pick': { 'attention:pick': picked } } });
  expect(sent()).toMatchObject({ action: 'answer', ref: 'run-1:p1', choose: ['eu', 'ap'] });
  expect(JSON.stringify(slack.updates.at(-1))).toContain('Chose eu, ap by <@U1>');
});

test('an answer form that cannot open tells the member', async () => {
  await notify(wait('message'));
  slack.failOpen = new Error('expired_trigger_id');
  await click(button('Answer'));
  expect(slack.ephemerals).toEqual([
    expect.objectContaining({ user: 'U1', text: expect.stringContaining('Could not open') }),
  ]);
});

test('an unreadable answer form submission tells the member and sends nothing', async () => {
  await notify(wait('message'));
  await submit('eu-west-1', JSON.stringify({ notice: { channel: 'C9', ts: 'msg-1' } }));
  expect(runAction).not.toHaveBeenCalled();
  expect(slack.ephemerals).toEqual([
    expect.objectContaining({ user: 'U1', text: expect.stringContaining('could not be read') }),
  ]);
});

test('an answer to a notice the plugin no longer remembers still settles it', async () => {
  await notify(wait('select', [{ id: 'eu' }]));
  const control = button('eu');
  await plugin.stop();
  slack = new StubSlack();
  plugin = new SlackPlugin(new SlackAdapter(() => slack.asApp()));
  await plugin.start({ inbound: async () => ({ status: 'accepted' }), runAction });
  await click(control);
  expect(slack.updates).toEqual([
    expect.objectContaining({ ts: 'msg-1', text: expect.stringContaining('Chose eu by <@U1>') }),
  ]);
  expect(slack.posts).toEqual([]);
});

for (const response of [
  { status: 'forbidden', message: 'Only the starter may act' },
  { status: 'refused', message: 'That pause is no longer open' },
] satisfies ChatRunActionResponse[]) {
  test(`a ${response.status} answer is shown only to the member and leaves the notice open`, async () => {
    await notify(wait('select', [{ id: 'eu' }]));
    runAction.mockResolvedValueOnce(response);
    await click(button('eu'), undefined, 'U2');
    expect(slack.ephemerals).toEqual([
      expect.objectContaining({
        channel: 'C9',
        user: 'U2',
        thread_ts: undefined,
        text: expect.stringContaining(response.message),
      }),
    ]);
    expect(slack.posts).toHaveLength(1);
    expect(slack.updates).toEqual([]);
  });
}

test('a destination thread hosts the notice, and the follow-up closes it in that thread', async () => {
  const conversationId = await notify(wait('select', [{ id: 'eu' }]), 'C9:100.1');
  expect(slack.posts[0]).toMatchObject({ channel: 'C9', thread_ts: '100.1' });
  expect(conversationId).toBe('C9:100.1');
  await plugin.attentionNotice({
    destination: 'C9:100.1',
    conversationId,
    notice: {
      type: 'terminal',
      runId: 'run-1',
      workflowName: 'deploy',
      status: 'completed',
      completedOutcome: 'built',
      totalCostUsd: 0.5,
    },
  });
  expect(slack.posts[1]).toMatchObject({ channel: 'C9', thread_ts: '100.1' });
  expect(JSON.stringify(blocksOf(1))).toContain('authored outcome: built');
  await plugin.attentionNotice({
    destination: 'C9:100.1',
    conversationId,
    notice: {
      type: 'terminal',
      runId: 'run-2',
      workflowName: 'deploy',
      status: 'completed',
      completedOutcome: 'unavailable',
    },
  });
  expect(JSON.stringify(blocksOf(2))).toContain('authored outcome: unavailable');
  expect(JSON.stringify(blocksOf(2))).not.toContain('failed to read');
  expect(JSON.stringify(blocksOf(1))).toContain('total cost: $0.5000');
  expect(slack.updates).toEqual([
    expect.objectContaining({
      channel: 'C9',
      ts: 'msg-1',
      text: expect.stringContaining('Closed'),
    }),
  ]);
});

test.each([
  ['a named outcome', { completedOutcome: 'return' }, ' · authored outcome: return'],
  [
    'a boolean outcome',
    { completedOutcome: 'failed', authoredOutcome: 'failed' },
    ' · authored outcome: failed',
  ],
  ['no declared outcome', {}, ''],
] as const)('a terminal notice posts %s in its text', async (_, fields, suffix) => {
  await plugin.attentionNotice({
    destination: 'C9',
    notice: {
      type: 'terminal',
      runId: 'run-1',
      workflowName: 'deploy',
      status: 'completed',
      ...fields,
    },
  });
  expect(slack.posts[0]).toMatchObject({
    text: `:white_check_mark: Workflow completed (deploy)${suffix}`,
  });
});

test('a failed terminal post still closes the run notices, and the failure surfaces', async () => {
  await notify(wait('select', [{ id: 'eu' }]));
  slack.failPost = new Error('channel_not_found');
  await expect(
    plugin.attentionNotice({
      destination: 'C9',
      notice: { type: 'terminal', runId: 'run-1', workflowName: 'deploy', status: 'failed' },
    })
  ).rejects.toThrow('channel_not_found');
  expect(slack.updates).toEqual([
    expect.objectContaining({ ts: 'msg-1', text: expect.stringContaining('Closed') }),
  ]);
});

test('a finished run closes only its own notices, and another run keeps live controls', async () => {
  await notify(wait('select', [{ id: 'eu' }]));
  await notify({ ...wait('select', [{ id: 'us' }]), runId: 'run-2', ref: 'run-2:p1' });
  const otherRun = button('us');
  await plugin.attentionNotice({
    destination: 'C9',
    notice: { type: 'terminal', runId: 'run-1', workflowName: 'deploy', status: 'completed' },
  });
  expect(slack.updates).toEqual([
    expect.objectContaining({ ts: 'msg-1', text: expect.stringContaining('Closed') }),
  ]);
  await click(otherRun);
  expect(sent()).toMatchObject({ action: 'answer', ref: 'run-2:p1' });
});

test('a select wait shows its recommendation and what each option does', async () => {
  await notify({
    ...wait('select', [
      { id: 'eu', label: 'Europe', does: 'Deploys to the Frankfurt region.' },
      { id: 'us' },
    ]),
    recommendation: { option: 'eu', why: 'Most traffic is in Europe.', confidence: 'high' },
  });
  const text = JSON.stringify(blocksOf(-1));
  expect(text).toContain('*Recommended:* eu (high confidence). Most traffic is in Europe.');
  expect(text).toContain('*Europe*: Deploys to the Frankfurt region.');
});

test('options beyond Slack limits render the notice without controls', async () => {
  const options = Array.from({ length: 101 }, (_, index) => ({ id: `o${String(index)}` }));
  const answer = cliAnswer(options, ' [--choose <id>]…');
  await notify({ ...wait('multi_select', options), cliAnswer: answer });
  expect(buttons()).toEqual([]);
  expect(JSON.stringify(blocksOf(0))).toContain('answer in Archon');
  expect(expectCliAnswer(answer)).toBe(101);
});

/** Every mrkdwn text the last post shows, block by block. */
function shownTexts(): string[] {
  return blocksOf(-1).flatMap(block => {
    if (block.type === 'section' && 'text' in block && block.text) return [block.text.text];
    if (block.type === 'context' && 'elements' in block)
      return (block.elements as { text?: string }[]).flatMap(element =>
        element.text === undefined ? [] : [element.text]
      );
    return [];
  });
}

type CliAnswer = NonNullable<WaitNotice['cliAnswer']>;

/** A CLI answer in the shape the host's owner (`pauseAnswer`) spells it. */
function cliAnswer(options: WaitNotice['options'], more = ''): CliAnswer {
  return {
    command: `archon workflow answer --ref ${paused.ref}`,
    see: `archon workflow attention ${paused.runId}`,
    choices: options.map(({ id, label, does }) => ({
      label: label === undefined ? id : `${label} (${id})`,
      ...(does === undefined ? {} : { does }),
      command: `archon workflow answer --ref ${paused.ref} --choose ${id}${more} [--text <text>]`,
    })),
  };
}

/**
 * The last post is within Slack's limits, shows the answer command and where every choice is
 * listed, and counts exactly the choices whose command it does not show whole on its own
 * line; its fallback text names the ref. Returns how many choice commands it shows.
 */
function expectCliAnswer(answer: CliAnswer): number {
  expect(blocksOf(-1).length).toBeLessThanOrEqual(50);
  const shown = shownTexts();
  for (const text of shown) expect(text.length).toBeLessThanOrEqual(3000);
  const all = shown.join('\n');
  expect(all).toContain(`\`${answer.command}\``);
  expect(all).toContain(`\`${answer.see}\``);
  const lines = all.split('\n');
  const commands = answer.choices.filter(({ command }) => lines.includes(`  \`${command}\``));
  const hidden = answer.choices.length - commands.length;
  if (hidden === 0) expect(all).not.toContain('not shown here');
  else
    expect(all).toContain(
      `${String(hidden)} more ${hidden === 1 ? 'choice' : 'choices'} not shown here: \`${answer.see}\``
    );
  expect(slack.posts.at(-1)).toMatchObject({ text: expect.stringContaining(paused.ref) });
  return commands.length;
}

test.each([2, 40])('a notice shows each of %s short choices with its command', async count => {
  const options = Array.from({ length: count }, (_, i) => ({ id: `choice-${String(i)}` }));
  const answer = cliAnswer(options);
  await notify({ ...wait('select', options), message: 'Pick one', cliAnswer: answer });
  expect(expectCliAnswer(answer)).toBe(count);
  // The controls, each option and Cancel, still fit beside the CLI answer.
  expect(buttons()).toHaveLength(count + 1);
});

test('a notice shows the files its question names', async () => {
  const options = [{ id: 'approve' }];
  const artifacts = ['Read plan.md: `archon workflow artifacts run-1 plan.md`'];
  await notify({ ...wait('approval', options), cliAnswer: { ...cliAnswer(options), artifacts } });
  expect(shownTexts().join('\n')).toContain('plan.md');
});

test('a long first label is cut, never its command or the next choice', async () => {
  const options = [{ id: 'long', label: 'x'.repeat(3100) }, { id: 'short' }];
  const answer = cliAnswer(options);
  await notify({ ...wait('select', options), cliAnswer: answer });
  expect(expectCliAnswer(answer)).toBe(2);
});

test.each([
  // One block per choice, beside the intro, the controls and the CLI head and summary.
  ['select', 40, '', 40],
  ['multi_select', 40, ' [--choose <id>]…', 40],
  ['select', 60, '', 44],
  ['multi_select', 60, ' [--choose <id>]…', 46],
] as const)(
  'a %s of %s long descriptions fits Slack, its descriptions cut and the rest summarised',
  async (form, count, more, shown) => {
    const options = Array.from({ length: count }, (_, i) => ({
      id: `check-${String(i)}`,
      does: 'x'.repeat(2950),
    }));
    const answer = cliAnswer(options, more);
    await notify({ ...wait(form, options), cliAnswer: answer });
    expect(expectCliAnswer(answer)).toBe(shown);
  }
);
