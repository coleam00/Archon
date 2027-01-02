import { describe, expect, test } from 'bun:test';
import {
  buildRunLog,
  nodeTurns,
  pairProviderToolCalls,
  runToolCalls,
  type LogEntry,
  type RunLogInput,
  type Turn,
} from './run-log';
import { mergeProviderEventRecords, type ProviderEventRecord } from './provider-events';
import type { RunProviderEvents } from './provider-events';
import { toMessage, type Message } from '../primitives/message';
import { toRunEvent, type RunEvent, type RunNodeState } from '../primitives/event';

const T0 = Date.parse('2026-10-02T10:00:00.000Z');
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();

function record(
  stepName: string,
  attemptId: string | null,
  seq: number,
  observedAt: string,
  event: ProviderEventRecord['event']
): ProviderEventRecord {
  return { runId: 'r1', stepName, attemptId, seq, observedAt, event };
}

const say = (text: string, continuesPreviousBlock = false): ProviderEventRecord['event'] => ({
  type: 'agent_message_chunk',
  text,
  ...(continuesPreviousBlock ? { continuesPreviousBlock: true as const } : {}),
});
const call = (toolCallId: string, name: string): ProviderEventRecord['event'] => ({
  type: 'tool_call',
  toolCallId,
  name,
});
const done = (toolCallId: string): ProviderEventRecord['event'] => ({
  type: 'tool_call_update',
  toolCallId,
  status: 'completed',
});

/** One step's records in one attempt, all observed at the same instant. */
function step(
  name: string,
  events: ProviderEventRecord['event'][],
  when = at(1)
): ProviderEventRecord[] {
  return events.map((event, seq) => record(name, 'a1', seq, when, event));
}

function transition(
  nodeId: string,
  type: 'started' | 'completed' | 'failed' | 'skipped',
  seconds: number,
  data: Record<string, unknown> = {}
): RunEvent {
  return toRunEvent({
    id: `${nodeId}-${type}`,
    workflow_run_id: 'r1',
    event_type: `node_${type}`,
    step_index: null,
    step_name: nodeId,
    data,
    created_at: at(seconds),
  });
}

/** A node that started at `start` and ended `durationMs` later in `state`. */
function node(
  nodeId: string,
  start: number,
  state: RunNodeState['state'],
  durationMs?: number,
  data: Record<string, unknown> = {}
): { events: RunEvent[]; state: RunNodeState } {
  const events = [transition(nodeId, 'started', start)];
  if (state === 'completed' || state === 'failed' || state === 'skipped') {
    events.push(
      transition(nodeId, state, start + (durationMs ?? 0) / 1000, {
        duration_ms: durationMs,
        ...data,
      })
    );
  }
  return { events, state: { node_id: nodeId, state } };
}

function message(
  id: string,
  content: string,
  seconds: number,
  metadata: Record<string, unknown> = {},
  role: 'assistant' | 'user' = 'assistant'
): Message {
  return toMessage({
    id,
    role,
    content,
    metadata: JSON.stringify(metadata),
    created_at: at(seconds),
  });
}

function build(
  nodes: { events: RunEvent[]; state: RunNodeState }[],
  { events = [], ...rest }: Partial<RunLogInput> = {}
): ReturnType<typeof buildRunLog> {
  return buildRunLog({
    messages: [],
    subRuns: [],
    providerEvents: new Map(),
    knownPaths: [],
    loopRounds: [],
    round: null,
    selectedNodeId: null,
    filter: 'all',
    showSystem: false,
    waitingNodeId: null,
    ended: false,
    ...rest,
    events: [...nodes.flatMap(n => n.events), ...events],
    nodes: nodes.map(n => n.state),
  });
}

function turnShape(turn: Turn): (string | null)[] {
  return [
    turn.text,
    ...turn.items.map(item =>
      item.kind === 'tool' ? (item.call.name ?? null) : item.event.hookName
    ),
  ];
}

/** What a reader sees, in order: sections with their turns, folds, and cards. */
function shape(entries: readonly LogEntry[]): unknown[] {
  return entries.map(e => {
    if (e.kind === 'section') return { section: e.stepName, turns: e.turns.map(turnShape) };
    if (e.kind === 'fold') return { fold: e.sections.map(s => s.stepName) };
    if (e.kind === 'message') return { message: e.message.content };
    return e.kind;
  });
}

describe('pairProviderToolCalls', () => {
  test('an ordinary update with no start is still not shown', () => {
    const paired = pairProviderToolCalls(
      new Map([
        [
          'build',
          step('build', [{ type: 'tool_call_update', toolCallId: 'lost', status: 'completed' }]),
        ],
      ])
    );
    expect(paired).toEqual([]);
  });

  test('pairs two concurrent calls of one tool by id, not by name or order', () => {
    const events: RunProviderEvents = new Map([
      [
        'implement',
        [
          record('implement', 'a1', 0, '2026-10-02T10:00:00.000Z', {
            type: 'tool_call',
            toolCallId: 'x',
            name: 'Bash',
            rawInput: { command: 'sleep 2' },
          }),
          record('implement', 'a1', 1, '2026-10-02T10:00:00.010Z', {
            type: 'tool_call',
            toolCallId: 'y',
            name: 'Bash',
            rawInput: { command: 'ls' },
          }),
          record('implement', 'a1', 2, '2026-10-02T10:00:00.050Z', {
            type: 'tool_call_update',
            toolCallId: 'y',
            status: 'completed',
            output: 'a.ts',
          }),
          record('implement', 'a1', 3, '2026-10-02T10:00:02.000Z', {
            type: 'tool_call_update',
            toolCallId: 'x',
            status: 'failed',
            output: 'x'.repeat(16_384),
            outputTruncated: true,
            exitCode: 1,
          }),
        ],
      ],
    ]);

    expect(pairProviderToolCalls(events).map(p => [p.nodeId, p.call])).toEqual([
      [
        'implement',
        {
          name: 'Bash',
          input: { command: 'sleep 2' },
          status: 'failed',
          output: 'x'.repeat(16_384),
          outputTruncated: true,
          exitCode: 1,
          durationMs: 2000,
        },
      ],
      [
        'implement',
        {
          name: 'Bash',
          input: { command: 'ls' },
          status: 'completed',
          output: 'a.ts',
          durationMs: 40,
        },
      ],
    ]);
  });

  test('a legacy record pairs within its own null attempt, and keeps its title beside its name', () => {
    const events: RunProviderEvents = new Map([
      [
        'plan',
        [
          record('plan', null, 0, '2026-10-02T10:00:00.000Z', {
            type: 'tool_call',
            toolCallId: 'anonymous-1',
            name: 'command_execution',
            title: 'git status',
          }),
          record('plan', null, 1, '2026-10-02T10:00:01.000Z', {
            type: 'tool_call_update',
            toolCallId: 'anonymous-1',
            status: 'cancelled',
          }),
          // A retry's call with the same id is its own call.
          record('plan', 'a2', 0, '2026-10-02T10:00:05.000Z', {
            type: 'tool_call',
            toolCallId: 'anonymous-1',
            name: 'Read',
          }),
        ],
      ],
    ]);

    expect(
      pairProviderToolCalls(events).map(p => [
        p.call.name,
        p.call.title,
        p.call.status,
        p.call.durationMs,
      ])
    ).toEqual([
      // A legacy row's time is too coarse to time the call.
      ['command_execution', 'git status', 'cancelled', undefined],
      ['Read', undefined, undefined, undefined],
    ]);
  });
});

describe('nodeTurns', () => {
  test('nests each call under the text before it, by sequence, when every record shares one time', () => {
    const turns = nodeTurns(
      'route',
      step('route', [
        say('I will read the issue.'),
        say('Then the policy.'),
        call('t1', 'Read'),
        done('t1'),
        call('t2', 'Grep'),
        say('Now the triage report.'),
        call('t3', 'Bash'),
        say('Continued', false),
        say(' in one block.', true),
      ]),
      false
    );
    expect(turns.map(turnShape)).toEqual([
      ['I will read the issue.\n\nThen the policy.', 'Read', 'Grep'],
      ['Now the triage report.', 'Bash'],
      ['Continued in one block.'],
    ]);
  });

  test('a refusal the turn never started is an item of its turn', () => {
    const turns = nodeTurns(
      'build',
      step('build', [
        say('The command was declined.'),
        {
          type: 'tool_call_update',
          toolCallId: 'declined-background',
          status: 'failed',
          refused: true,
          output: 'declined by the operator',
        },
      ]),
      true
    );

    expect(turns.map(turnShape)).toEqual([['The command was declined.', null]]);
    const item = turns[0]?.items[0];
    expect(item?.kind).toBe('tool');
    if (item?.kind === 'tool') {
      expect(item.call).toEqual({
        input: undefined,
        status: 'failed',
        refused: true,
        output: 'declined by the operator',
      });
    }
    // Paired on its own, it keeps its step's time and invents no start.
    const events: RunProviderEvents = new Map([
      [
        'build',
        step('build', [
          {
            type: 'tool_call_update',
            toolCallId: 'declined-background',
            status: 'failed',
            refused: true,
            output: 'declined by the operator',
          },
        ]),
      ],
    ]);
    expect(pairProviderToolCalls(events)[0]?.timestamp).toBe(at(1));
    expect(runToolCalls([], events).count).toBe(1);
  });

  test('a new attempt opens a new turn, and a call before any text opens one with no text', () => {
    const turns = nodeTurns(
      'plan',
      [
        record('plan', 'a1', 0, at(1), call('t1', 'Read')),
        record('plan', 'a1', 1, at(1), say('Retrying after a failure.')),
        record('plan', 'a2', 0, at(5), say('Second attempt.')),
        record('plan', 'a2', 1, at(5), call('t1', 'Read')),
        record('plan', 'a3', 0, at(9), call('t2', 'Bash')),
      ],
      false
    );
    expect(turns.map(turnShape)).toEqual([
      [null, 'Read'],
      ['Retrying after a failure.'],
      ['Second attempt.', 'Read'],
      [null, 'Bash'],
    ]);
  });
});

describe('buildRunLog', () => {
  test('a provider slot wait reads as a line in the log', () => {
    const wait = toRunEvent({
      id: 'w1',
      workflow_run_id: 'r1',
      event_type: 'provider_slot_wait',
      step_index: null,
      step_name: 'review',
      data: { state: 'waiting', nodeId: 'review', provider: 'codex', attemptId: 'a', capacity: 1 },
      created_at: at(2),
    });
    const log = build([node('review', 1, 'running')], { events: [wait] });
    const lines = log.entries.flatMap(e => (e.kind === 'text' ? [e.event.content] : []));
    expect(lines).toEqual(['Waiting for a codex slot (cap 1)']);
  });

  const marked = (step: string): Record<string, unknown> => ({ nodeText: { stepName: step } });

  test('renders no empty message, not even behind System', () => {
    const log = build([], {
      messages: [message('m1', '   ', 1), message('m2', 'Real text', 2)],
      showSystem: true,
    });
    expect(shape(log.entries)).toEqual([{ message: 'Real text' }]);
    expect(log.messageCount).toBe(1);
  });

  test("draws a marked run's text from its provider events, leaving the marked copies out", () => {
    const route = node('route', 0, 'completed', 60_000);
    const log = build([route], {
      messages: [message('m1', 'I will read the issue.', 2, marked('route'))],
      providerEvents: new Map([
        ['route', step('route', [say('I will read the issue.'), call('t1', 'Read')])],
      ]),
    });
    expect(shape(log.entries)).toEqual([
      { section: 'route', turns: [['I will read the issue.', 'Read']] },
    ]);
    expect([log.messageCount, log.toolCallCount]).toEqual([1, 1]);
  });

  test('shows a marked message as its step’s first turn when the step recorded no text', () => {
    const route = node('route', 0, 'completed', 60_000);
    const log = build([route], {
      messages: [
        message('m1', 'Lost from the events.', 2, marked('route')),
        message('m2', 'Text of a step with no section.', 3, marked('elsewhere')),
      ],
      providerEvents: new Map([['route', step('route', [call('t1', 'Read')])]]),
    });
    expect(shape(log.entries)).toEqual([
      { section: 'route', turns: [['Lost from the events.'], [null, 'Read']] },
      { message: 'Text of a step with no section.' },
    ]);
  });

  test('a live batch run with no relay yet draws its turns’ text from its events', () => {
    // Batch mode relays a node's text only when the node ends.
    const route = node('route', 0, 'running');
    const log = build([route], {
      messages: [
        message('u1', 'Build issue #3', -1, {}, 'user'),
        // The engine's startup notice, as it sends every message: stamped.
        message('s1', 'Starting workflow', -0.5, {
          category: 'workflow_status',
          engineNotice: true,
        }),
      ],
      providerEvents: new Map([
        ['route', step('route', [say('Reading.'), call('t1', 'Bash'), say('Looks right so far.')])],
      ]),
    });
    expect(shape(log.entries)).toEqual([
      { message: 'Build issue #3' },
      { section: 'route', turns: [['Reading.', 'Bash'], ['Looks right so far.']] },
    ]);
  });

  test('a run whose only agent node failed before any relay keeps its turns’ text', () => {
    const implement = node('implement', 0, 'failed', 30_000);
    const log = build([implement], {
      messages: [
        message('f1', '❌ **Workflow failed**: implement failed', 31, { engineNotice: true }),
      ],
      providerEvents: new Map([
        [
          'implement',
          step('implement', [call('t1', 'Bash'), say('The tree is dirty; I will stop here.')]),
        ],
      ]),
    });
    expect(shape(log.entries)).toEqual([
      { section: 'implement', turns: [[null, 'Bash'], ['The tree is dirty; I will stop here.']] },
      { message: '❌ **Workflow failed**: implement failed' },
    ]);
  });

  test('a blank message whose calls the log draws from events makes no card', () => {
    const route = node('route', 0, 'completed', 60_000);
    const log = build([route], {
      messages: [message('m1', '', 2, { toolCalls: [{ name: 'StructuredOutput' }] })],
      providerEvents: new Map([
        ['route', step('route', [say('Deciding.'), call('t1', 'StructuredOutput')])],
      ]),
    });
    expect(shape(log.entries)).toEqual([
      { section: 'route', turns: [['Deciding.', 'StructuredOutput']] },
    ]);
    expect(log.messageCount).toBe(1);
  });

  test('an older run shows its messages and calls side by side in recorded order, each message in its own node', () => {
    // Recorded before the engine marked its sends: no message carries a mark. As SQLite
    // stores them, each message's `created_at` is naive UTC to the second, stamped after
    // the calls it made; the viewer is west of UTC, so a time read as local would misorder.
    const stored = (id: string, content: string, seconds: number): Message => ({
      ...message(id, content, seconds),
      timestamp: at(seconds).replace('T', ' ').slice(0, 19),
    });
    const route = node('route', 0, 'completed', 30_000);
    const gate = node('gate', 30, 'skipped');
    const plan = node('plan', 31, 'running');
    const viewerTimezone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      const log = build([route, gate, plan], {
        messages: [
          stored('m1', 'I will read the issue.', 6),
          // Stored after `route` ended, when `gate` was skipped and `plan` had started.
          stored('m2', 'The tree is clean.', 31),
          stored('m3', 'Planning.', 40),
        ],
        providerEvents: new Map([
          [
            'route',
            [
              record('route', 'a1', 0, at(2), say('I will read the issue.')),
              record('route', 'a1', 1, at(3), call('t0', 'Read')),
              record('route', 'a1', 2, at(5), call('t1', 'Grep')),
              record('route', 'a1', 3, at(12), say('The tree is clean.')),
              record('route', 'a1', 4, at(12), call('t2', 'Bash')),
            ],
          ],
          ['plan', [record('plan', 'a1', 0, at(35), call('t3', 'Glob'))]],
        ]),
      });
      expect(shape(log.entries)).toEqual([
        {
          section: 'route',
          turns: [
            [null, 'Read', 'Grep'],
            ['I will read the issue.'],
            [null, 'Bash'],
            ['The tree is clean.'],
          ],
        },
        { section: 'gate', turns: [] },
        { section: 'plan', turns: [[null, 'Glob'], ['Planning.']] },
      ]);
      expect([log.messageCount, log.toolCallCount]).toEqual([3, 4]);
    } finally {
      if (viewerTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = viewerTimezone;
    }
  });

  test('an engine notice stays a card in its node’s window, between the sections', () => {
    const plan = node('plan', 0, 'failed', 30_000);
    const report = node('report', 60, 'completed', 20_000);
    const log = build([plan, report], {
      messages: [
        message('m1', 'Node plan failed', 31, { engineNotice: true }),
        message('m2', 'Said.', 2, marked('plan')),
      ],
      providerEvents: new Map([['plan', step('plan', [say('Said.')])]]),
    });
    expect(shape(log.entries)).toEqual([
      { section: 'plan', turns: [['Said.']] },
      { message: 'Node plan failed' },
      { section: 'report', turns: [] },
    ]);
  });

  test('a step with events and no node of its id gets its own section, placed by time', () => {
    const plan = node('plan', 0, 'completed', 30_000);
    const report = node('report', 60, 'completed', 20_000);
    const log = build([plan, report], {
      providerEvents: new Map([
        ['group/0/body', step('group/0/body', [call('t1', 'Bash')], at(40))],
      ]),
    });
    expect(shape(log.entries)).toEqual([
      { section: 'plan', turns: [] },
      { section: 'group/0/body', turns: [[null, 'Bash']] },
      { section: 'report', turns: [] },
    ]);
    const orphan = log.entries[1];
    expect(orphan?.kind === 'section' ? orphan.node : 'not a section').toBeNull();
  });

  test('a sub-run shows at the step that started it, and one of no shown step is not lost', () => {
    const subRun = (id: string, nodeId: string | null) =>
      ({ id, workflow: 'part', status: 'completed', nodeId, index: null }) as const;
    const nodes = [node('skip', 0, 'skipped'), node('parts', 1, 'completed', 1000)];
    const subRuns = [subRun('a', 'parts'), subRun('b', 'gone'), subRun('c', null)];
    const log = build(nodes, { subRuns });
    // Both steps are quick: only the sub-run keeps the second one out of a fold.
    expect(
      log.entries.map(e => (e.kind === 'section' ? [e.stepName, e.subRuns.map(s => s.id)] : e.kind))
    ).toEqual([
      ['skip', []],
      ['parts', ['a']],
    ]);
    expect(log.otherSubRuns?.map(s => s.id)).toEqual(['b', 'c']);
    expect(build(nodes, { subRuns, selectedNodeId: 'parts' }).otherSubRuns).toEqual([]);
  });

  describe('folds', () => {
    test('folds two or more consecutive skipped or sub-5 s nodes, and no others', () => {
      const log = build([
        node('start', 0, 'completed', 1000),
        node('pick', 1, 'skipped'),
        node('facts', 2, 'completed', 4999),
        node('route', 3, 'completed', 5000),
        node('lonely', 20, 'skipped'),
        node('work', 21, 'failed', 100),
        node('a', 30, 'skipped'),
        node('live', 31, 'running'),
      ]);
      expect(shape(log.entries)).toEqual([
        { fold: ['start', 'pick', 'facts'] },
        { section: 'route', turns: [] },
        { section: 'lonely', turns: [] },
        { section: 'work', turns: [] },
        { section: 'a', turns: [] },
        { section: 'live', turns: [] },
      ]);
    });

    test('a card between two quick nodes breaks the fold', () => {
      const log = build([node('a', 0, 'completed', 100), node('b', 10, 'skipped')], {
        messages: [message('m1', 'Between them', 5, { engineNotice: true })],
      });
      expect(shape(log.entries)).toEqual([
        { section: 'a', turns: [] },
        { message: 'Between them' },
        { section: 'b', turns: [] },
      ]);
    });

    test('a selected node is never folded', () => {
      const log = build([node('a', 0, 'completed', 100), node('b', 10, 'skipped')], {
        selectedNodeId: 'a',
      });
      expect(shape(log.entries)).toEqual([{ section: 'a', turns: [] }]);
    });
  });

  test.each(['all', 'said', 'tools'] as const)(
    'the node filter and the %s filter work together',
    filter => {
      const plan = node('plan', 0, 'completed', 30_000);
      const report = node('report', 60, 'completed', 20_000);
      const log = build([plan, report], {
        filter,
        selectedNodeId: 'plan',
        messages: [
          message('m1', 'Said in plan.', 1, marked('plan')),
          message('m2', 'A notice during plan', 10),
          message('m3', 'A notice during report', 70),
        ],
        providerEvents: new Map([
          ['plan', step('plan', [say('Said in plan.'), call('t1', 'Read'), say('Wrapping up.')])],
          ['report', step('report', [say('Report.'), call('t2', 'Bash')], at(61))],
        ]),
      });
      expect(shape(log.entries)).toEqual(
        filter === 'tools'
          ? [{ section: 'plan', turns: [['Said in plan.', 'Read']] }]
          : [
              { section: 'plan', turns: [['Said in plan.', 'Read'], ['Wrapping up.']] },
              { message: 'A notice during plan' },
            ]
      );
    }
  );

  test.each(['a', 'b', 'group.inner'])(
    'an event that names step %s shows under that step only, whatever runs beside it',
    selectedNodeId => {
      const sentTo = (step: string): RunEvent =>
        toRunEvent({
          id: `sent-${step}`,
          workflow_run_id: 'r1',
          event_type: 'operator_message',
          step_index: null,
          step_name: step,
          data: { text: `For ${step}` },
          operator_message: 'Sent',
          created_at: at(10),
        });
      // `b` starts right after `a`, so `b`'s window holds everything sent to either.
      const log = build([node('a', 0, 'completed', 30_000), node('b', 1, 'completed', 30_000)], {
        events: [sentTo('a'), sentTo('b'), sentTo('group.inner')],
        providerEvents: new Map([['group.inner', step('group.inner', [say('Hi.')])]]),
        selectedNodeId,
      });
      expect(log.entries.flatMap(e => (e.kind === 'text' ? [e.event.content] : []))).toEqual([
        `Sent:\nFor ${selectedNodeId}`,
      ]);
    }
  );

  test('a live run that gains entries grows the open turn, then opens the next', () => {
    const implement = node('implement', 0, 'running');
    const load = step('implement', [say('Reading the code.'), call('t1', 'Read'), done('t1')]);
    const messages = [message('m1', 'Reading the code.', 1, marked('implement'))];
    const at0 = (records: ProviderEventRecord[]): unknown =>
      shape(
        build([implement], { messages, providerEvents: new Map([['implement', records]]) }).entries
      );

    let held = mergeProviderEventRecords([], load, 'load');
    expect(at0(held)).toEqual([{ section: 'implement', turns: [['Reading the code.', 'Read']] }]);

    held = mergeProviderEventRecords(
      held,
      [record('implement', 'a1', 3, at(2), call('t2', 'Grep'))],
      'after'
    );
    expect(at0(held)).toEqual([
      { section: 'implement', turns: [['Reading the code.', 'Read', 'Grep']] },
    ]);

    held = mergeProviderEventRecords(
      held,
      [
        record('implement', 'a1', 5, at(3), call('t3', 'Bash')),
        record('implement', 'a1', 4, at(3), say('Now the fix.')),
      ],
      'after'
    );
    expect(at0(held)).toEqual([
      {
        section: 'implement',
        turns: [
          ['Reading the code.', 'Read', 'Grep'],
          ['Now the fix.', 'Bash'],
        ],
      },
    ]);
  });

  test('marks the node a paused run waits at', () => {
    const log = build([node('gate', 0, 'running')], { waitingNodeId: 'gate' });
    const section = log.entries[0];
    expect(section?.kind === 'section' ? section.look : 'not a section').toBe('waiting');
  });
});

describe('one round of a loop', () => {
  /** `fix` in the loop `outer`, and `outer.inner.check` in the loop inside it, by round. */
  const frames = (...iterations: number[]) =>
    iterations.map((iteration, depth) => ({ groupId: depth === 0 ? 'outer' : 'inner', iteration }));
  const ran = (nodeId: string, path: number[], start: number, attemptId: string) => ({
    events: (['started', 'completed'] as const).map((type, i) =>
      transition(nodeId, type, start + i * 2, {
        attempt: { id: attemptId },
        invocation: { loopPath: frames(...path) },
      })
    ),
    round: {
      loop_group_path: frames(...path),
      nodes: [{ node_id: nodeId, state: 'completed' as const, started_at: at(start) }],
    },
  });
  const steps = [
    ran('outer.fix', [1], 0, 'fix-1'),
    ran('outer.inner.check', [1, 1], 10, 'check-1-1'),
    ran('outer.fix', [2], 20, 'fix-2'),
    ran('outer.inner.check', [2, 1], 30, 'check-2-1'),
  ];
  const spoke = (stepName: string, attemptId: string, seconds: number, tool?: string) => [
    record(stepName, attemptId, 0, at(seconds), say(`text of ${attemptId}`)),
    ...(tool === undefined
      ? []
      : [
          record(stepName, attemptId, 1, at(seconds), call(tool, tool)),
          record(stepName, attemptId, 2, at(seconds), done(tool)),
        ]),
  ];
  const logOf = (path: number[] | null): ReturnType<typeof buildRunLog> =>
    buildRunLog({
      messages: [
        message('relay', 'text of fix-1', 3, { nodeText: { stepName: 'outer.fix' } }),
        // Stored with a copy of its call, which the run's provider events already draw.
        message('said', 'Look at round two', 21, { toolCalls: [{ name: 'Copy' }] }, 'user'),
      ],
      events: steps.flatMap(s => s.events),
      nodes: [
        { node_id: 'outer.fix', state: 'completed' },
        { node_id: 'outer.inner.check', state: 'completed' },
      ],
      subRuns: [],
      loopRounds: steps.map(s => s.round),
      round: path === null ? null : frames(...path),
      providerEvents: new Map([
        [
          'outer.fix',
          [...spoke('outer.fix', 'fix-1', 1, 'Edit'), ...spoke('outer.fix', 'fix-2', 21)],
        ],
        [
          'outer.inner.check',
          [
            ...spoke('outer.inner.check', 'check-1-1', 11, 'Grep'),
            ...spoke('outer.inner.check', 'check-2-1', 31),
          ],
        ],
      ]),
      knownPaths: [],
      selectedNodeId: null,
      filter: 'all',
      showSystem: false,
      waitingNodeId: null,
      ended: false,
    });

  test('shows its own text and calls, and those of the rounds inside it', () => {
    const log = logOf([1]);
    expect(shape(log.entries)).toEqual([
      { section: 'outer.fix', turns: [['text of fix-1', 'Edit']] },
      { section: 'outer.inner.check', turns: [['text of check-1-1', 'Grep']] },
    ]);
    expect(log.toolCallCount).toBe(2);
    expect(shape(logOf([1, 1]).entries)).toEqual([
      { section: 'outer.inner.check', turns: [['text of check-1-1', 'Grep']] },
    ]);
  });

  test('a round that made no calls shows none of another round, nor the copy on a message', () => {
    const log = logOf([2]);
    expect(shape(log.entries)).toEqual([
      { section: 'outer.fix', turns: [['text of fix-2']] },
      { message: 'Look at round two' },
      { section: 'outer.inner.check', turns: [['text of check-2-1']] },
    ]);
    expect(log.toolCallCount).toBe(0);
  });
});
