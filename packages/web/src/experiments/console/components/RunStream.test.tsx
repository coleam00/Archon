import { describe, test, expect } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { RunStream } from './RunStream';
import type { ProviderEventRecord, RunProviderEvents } from '../lib/provider-events';
import { mergeProviderEventRecords } from '../lib/provider-events';
import { buildRunLog, type LogFilter, type RunLogInput } from '../lib/run-log';
import type { KnownPath } from '../lib/run-paths';
import type { Message } from '../primitives/message';
import { toRunEvent } from '../primitives/event';
import type { NodeTransitionEvent, RunEvent } from '../primitives/event';
import { StreamContextProvider } from '../lib/stream-context';

function record(
  stepName: string,
  attemptId: string | null,
  seq: number,
  observedAt: string,
  event: ProviderEventRecord['event']
): ProviderEventRecord {
  return { runId: 'r1', stepName, attemptId, seq, observedAt, event };
}

interface View {
  filter?: LogFilter;
  fullPaths?: boolean;
  knownPaths?: KnownPath[];
  showSystem?: boolean;
}

/** The log as the run page renders it: one build, then the stream. */
function renderLog(input: Partial<RunLogInput>, view: View = {}): string {
  const knownPaths = view.knownPaths ?? [];
  const showSystem = view.showSystem ?? false;
  const filter = view.filter ?? 'all';
  const log = buildRunLog({
    messages: [],
    events: [],
    nodes: [],
    subRuns: [],
    providerEvents: new Map(),
    loopRounds: [],
    round: null,
    selectedNodeId: null,
    waitingNodeId: null,
    ended: false,
    ...input,
    knownPaths,
    showSystem,
    filter,
  });
  return renderToStaticMarkup(
    <MemoryRouter>
      <StreamContextProvider value={{ runStartedAt: '2026-10-02T09:59:00.000Z' }}>
        <RunStream
          entries={log.entries}
          filter={filter}
          showSystem={showSystem}
          fullPaths={view.fullPaths ?? false}
          knownPaths={knownPaths}
          projectId="project-1"
          live
        />
      </StreamContextProvider>
    </MemoryRouter>
  );
}

const nodeStarted: NodeTransitionEvent = {
  id: 'n1',
  runId: 'r1',
  kind: 'node_transition',
  timestamp: '2026-10-02T09:59:59.000Z',
  nodeId: 'implement',
  nodeName: 'implement',
  transition: 'started',
  durationMs: null,
  attemptId: null,
  loopPath: [],
  skipReason: null,
  skipExpr: null,
  binding: null,
  costUsd: null,
  costPartial: false,
  costScope: null,
  stopReason: null,
  numTurns: null,
  tokens: null,
  output: null,
  structuredOutput: null,
  error: null,
  failureKind: null,
};
const completed = (fields: Partial<NodeTransitionEvent> = {}): NodeTransitionEvent => ({
  ...nodeStarted,
  id: 'n2',
  transition: 'completed',
  durationMs: 60_000,
  ...fields,
});
const message: Message = {
  id: 'm1',
  role: 'assistant',
  content: 'working',
  timestamp: '2026-10-02T10:00:00.000Z',
  toolCalls: [{ name: 'InlineOnly', input: {} }],
  error: null,
  files: [],
  category: null,
  dispatch: null,
  workflowResult: null,
  nodeText: null,
  engineNotice: false,
};

/** A running `implement` node with one message whose inline call is `InlineOnly`. */
function renderImplement(
  providerEvents: RunProviderEvents,
  selectedNodeId: string | null = null,
  filter: LogFilter = 'all'
): string {
  return renderLog(
    {
      messages: [message],
      events: [nodeStarted],
      nodes: [{ node_id: 'implement', state: 'running' }],
      providerEvents,
      selectedNodeId,
    },
    { filter }
  );
}

function bashCalls(count: number, durationMs = 100): ProviderEventRecord[] {
  return Array.from({ length: count }, (_, i) => [
    record('implement', 'a1', i * 2, '2026-10-02T10:00:00.000Z', {
      type: 'tool_call',
      toolCallId: `t${i.toString()}`,
      name: 'Bash',
      rawInput: { command: `step-${i.toString()}`, description: `Call number ${i.toString()}` },
    }),
    record(
      'implement',
      'a1',
      i * 2 + 1,
      new Date(Date.parse('2026-10-02T10:00:00.000Z') + durationMs).toISOString(),
      {
        type: 'tool_call_update',
        toolCallId: `t${i.toString()}`,
        status: 'completed',
      }
    ),
  ]).flat();
}

describe('RunStream tool rendering', () => {
  test('renders recorded hook lifecycle events in order beside tool calls', () => {
    const records: ProviderEventRecord[] = [
      record('implement', 'a1', 0, '2026-10-02T10:00:00.100Z', {
        type: 'hook',
        hookId: 'h1',
        hookName: 'check-policy',
        hookEvent: 'PreToolUse',
        status: 'started',
      }),
      record('implement', 'a1', 1, '2026-10-02T10:00:00.200Z', {
        type: 'hook',
        hookId: 'h1',
        hookName: 'check-policy',
        hookEvent: 'PreToolUse',
        status: 'succeeded',
        exitCode: 0,
      }),
      record('implement', 'a1', 2, '2026-10-02T10:00:00.300Z', {
        type: 'tool_call',
        toolCallId: 't1',
        name: 'Bash',
        rawInput: { command: 'git commit' },
      }),
      record('implement', 'a1', 3, '2026-10-02T10:00:00.400Z', {
        type: 'hook',
        hookId: 'h2',
        hookName: 'lint-check',
        hookEvent: 'PostToolUse',
        status: 'failed',
        exitCode: 2,
      }),
      record('implement', 'a1', 4, '2026-10-02T10:00:00.500Z', {
        type: 'hook',
        hookId: 'h3',
        hookName: 'cleanup',
        hookEvent: 'Stop',
        status: 'cancelled',
      }),
      record('implement', 'a1', 5, '2026-10-02T10:00:00.600Z', {
        type: 'tool_call_update',
        toolCallId: 't1',
        status: 'failed',
        exitCode: 1,
      }),
    ];
    const events: RunProviderEvents = new Map([
      ['implement', mergeProviderEventRecords([], records, 'load')],
      [
        'review',
        [
          record('review', 'a2', 0, '2026-10-02T10:00:00.700Z', {
            type: 'hook',
            hookId: 'h1',
            hookName: 'review-hook',
            hookEvent: 'PreToolUse',
            status: 'started',
          }),
        ],
      ],
    ]);
    const html = renderImplement(events, 'implement');
    for (const text of ['check-policy', 'PreToolUse', 'failed (exit 2)', 'cancelled', 'exit 1']) {
      expect(html).toContain(text);
    }
    expect(html).toContain('dateTime="2026-10-02T10:00:00.400Z"');
    expect(html.indexOf('started')).toBeLessThan(html.indexOf('succeeded'));
    expect(html.indexOf('succeeded')).toBeLessThan(html.indexOf('Bash'));
    expect(html.indexOf('Bash')).toBeLessThan(html.indexOf('lint-check'));
    expect(html.indexOf('lint-check')).toBeLessThan(html.indexOf('cleanup'));
    expect(html).not.toContain('review-hook');
    expect(html).not.toContain('InlineOnly');
    expect(renderImplement(events, 'review')).toContain('review-hook');
    expect(renderImplement(events, 'review')).not.toContain('lint-check');
  });

  test.each([
    ['native', ['a1']],
    ['legacy', [null]],
    ['native retries', ['a1', 'a2']],
    ['legacy then native', [null, 'a2']],
  ] as const)('preserves equal-time hook/tool order for %s', (_name, attempts) => {
    const timestamp = '2026-10-02T10:00:00.100Z';
    const records: ProviderEventRecord[] = [];
    const expectedOrder: string[] = [];
    for (const [attemptIndex, attemptId] of attempts.entries()) {
      // Two pairs per attempt keep each turn under the cap on shown calls.
      for (const [index, status] of (['started', 'failed'] as const).entries()) {
        const hookName = `hook-${attemptIndex}-${status}`;
        const toolName = `tool-${attemptIndex}-${status}`;
        records.push(
          record('implement', attemptId, index * 3, timestamp, {
            type: 'hook',
            hookId: hookName,
            hookName,
            hookEvent: 'PreToolUse',
            status,
          }),
          record('implement', attemptId, index * 3 + 1, timestamp, {
            type: 'tool_call',
            toolCallId: `t${index}`,
            name: toolName,
          }),
          record('implement', attemptId, index * 3 + 2, timestamp, {
            type: 'tool_call_update',
            toolCallId: `t${index}`,
            status: 'completed',
          })
        );
        expectedOrder.push(hookName, toolName);
      }
    }
    const html = renderImplement(
      new Map([['implement', mergeProviderEventRecords([], records, 'load')]])
    );
    const positions = expectedOrder.map(name => html.indexOf(name));
    for (const position of positions) expect(position).toBeGreaterThan(-1);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  test('hook records do not suppress message-inline tool calls', () => {
    const html = renderImplement(
      new Map([
        [
          'implement',
          [
            record('implement', 'a1', 0, '2026-10-02T10:00:00.100Z', {
              type: 'hook',
              hookId: 'h1',
              hookName: 'native-hook',
              hookEvent: 'PreToolUse',
              status: 'failed',
            }),
          ],
        ],
      ])
    );
    expect(html).toContain('native-hook');
    expect(html).toContain('InlineOnly');
  });

  test.each(['patch text', null, ['a', 1]].map(input => [input] as const))(
    'renders non-object tool input %j',
    input => {
      const html = renderImplement(
        new Map([
          [
            'implement',
            [
              record('implement', 'a1', 0, '2026-10-02T10:00:00.500Z', {
                type: 'tool_call',
                toolCallId: 'patch',
                name: 'apply_patch',
                rawInput: input,
              }),
            ],
          ],
        ])
      );
      expect(html).toContain('apply_patch');
      expect(html).toContain('▸');
      if (Array.isArray(input)) expect(html).toContain('[&quot;a&quot;,1]');
      else expect(html).toContain(String(input));
    }
  );

  test('a call with no recorded outcome reads as such once its node finished, not as running', () => {
    const lostUpdate: RunProviderEvents = new Map([
      [
        'implement',
        [
          record('implement', 'a1', 0, '2026-10-02T10:00:00.500Z', {
            type: 'tool_call',
            toolCallId: 'x',
            name: 'Grep',
          }),
        ],
      ],
    ]);
    const html = (events: NodeTransitionEvent[], state: 'running' | 'completed'): string =>
      renderLog({
        events,
        nodes: [{ node_id: 'implement', state }],
        providerEvents: lostUpdate,
      });

    expect(html([nodeStarted], 'running')).not.toContain('no result recorded');
    expect(html([nodeStarted, completed()], 'completed')).toContain('no result recorded');
  });

  test('falls back to message-inline tools for a run that recorded no tool events', () => {
    expect(renderImplement(new Map())).toContain('InlineOnly');
  });
});

describe('RunStream turns and rows', () => {
  const worktree = 'C:\\ws\\worktrees\\task-1';
  const knownPaths: KnownPath[] = [
    { kind: 'worktree', path: worktree },
    { kind: 'run_artifacts', path: 'C:\\ws\\artifacts\\runs\\r1' },
  ];
  const command = 'cd "C:/ws/worktrees/task-1" && cat "C:/ws/artifacts/runs/r1/plan.md"';
  const commandEvents: RunProviderEvents = new Map([
    [
      'implement',
      [
        record('implement', 'a1', 0, '2026-10-02T10:00:00.000Z', {
          type: 'agent_message_chunk',
          text: 'Reading the plan.',
        }),
        record('implement', 'a1', 1, '2026-10-02T10:00:00.000Z', {
          type: 'tool_call',
          toolCallId: 't1',
          name: 'Bash',
          // As the Claude provider records it: the title is the command itself.
          title: command,
          rawInput: { command, description: 'Read the plan' },
        }),
        record('implement', 'a1', 2, '2026-10-02T10:00:05.000Z', {
          type: 'tool_call_update',
          toolCallId: 't1',
          status: 'completed',
        }),
      ],
    ],
  ]);
  const commandRun = (view: View): string =>
    renderLog(
      {
        messages: [
          {
            ...message,
            content: 'Reading the plan.',
            toolCalls: [],
            nodeText: { stepName: 'implement' },
          },
        ],
        events: [nodeStarted, completed()],
        nodes: [{ node_id: 'implement', state: 'completed' }],
        providerEvents: commandEvents,
      },
      { knownPaths, ...view }
    );

  test('a turn leads with its text, then its calls by description, with known paths as tokens', () => {
    const html = commandRun({});
    expect(html.indexOf('Reading the plan.')).toBeLessThan(html.indexOf('Read the plan'));
    expect(html.match(/Commands run in/g)).toHaveLength(1);
    expect(html).toContain(`title="${worktree}"`);
    expect(html).toContain('cat &quot;<span title="C:/ws/artifacts/runs/r1"');
    expect(html).toContain('‹run›</span>/plan.md&quot;');
    expect(html).not.toContain('cd &quot;');
    // The row is slow at 5 s.
    expect(html).toContain('title="over 5 s"');
    expect(html).toContain('5.0 s');
  });

  test('a call with no description leads with its title, shortened, and does not repeat it', () => {
    // As the Codex provider records a command: its title is the command, with no description.
    const html = renderLog(
      {
        events: [nodeStarted, completed()],
        nodes: [{ node_id: 'implement', state: 'completed' }],
        providerEvents: new Map([
          [
            'implement',
            [
              record('implement', 'a1', 0, '2026-10-02T10:00:00.000Z', {
                type: 'tool_call',
                toolCallId: 't1',
                name: 'command_execution',
                title: command,
                rawInput: { command },
              }),
            ],
          ],
        ]),
      },
      { knownPaths }
    );
    expect(html).toContain('command_execution');
    expect(html).toContain('‹run›</span>/plan.md&quot;');
    expect(html).not.toContain('C:/ws/worktrees');
    expect(html.match(/plan\.md/g)).toHaveLength(1);
  });

  test('Full paths shows the raw command and drops the worktree line', () => {
    const html = commandRun({ fullPaths: true });
    expect(html).not.toContain('Commands run in');
    expect(html).not.toContain('‹');
    expect(html).toContain('cd &quot;C:/ws/worktrees/task-1&quot; &amp;&amp; cat');
  });

  test('"What it said" folds a turn’s calls into one control with their total time', () => {
    const html = commandRun({ filter: 'said' });
    expect(html).toContain('Reading the plan.');
    expect(html).toContain('1 tool call · 5.0 s');
    expect(html).not.toContain('Read the plan');
  });

  test('"Tool calls" hides the agent text and keeps the calls', () => {
    const html = commandRun({ filter: 'tools' });
    expect(html).not.toContain('Reading the plan.');
    expect(html).toContain('Read the plan');
  });

  test('a turn with more than five calls shows four, unless its node is still running', () => {
    const calls = (state: 'running' | 'completed'): string =>
      renderLog({
        events: state === 'running' ? [nodeStarted] : [nodeStarted, completed()],
        nodes: [{ node_id: 'implement', state }],
        providerEvents: new Map([['implement', bashCalls(6)]]),
      });
    const done = calls('completed');
    expect(done).toContain('Call number 3');
    expect(done).not.toContain('Call number 4');
    expect(done).toContain('Show 2 more');
    const live = calls('running');
    expect(live).toContain('Call number 5');
    expect(live).not.toContain('Show 2 more');
  });

  test('shows the node header: status, duration, cost, model, turns, tokens, calls and result chips', () => {
    const html = renderLog({
      events: [
        nodeStarted,
        completed({
          durationMs: 11370,
          binding: {
            provider: 'claude',
            model: 'sonnet',
            effort: 'high',
            resolvedModel: 'claude-haiku-5-5',
          },
          costUsd: 0.04,
          numTurns: 3,
          tokens: { input: 12000, output: 300 },
          structuredOutput: { decision: 'launch', route: 'plan', a: 1, b: true, c: null },
        }),
      ],
      nodes: [{ node_id: 'implement', state: 'completed' }],
      providerEvents: new Map([['implement', bashCalls(2)]]),
    });
    expect(html).toContain('completed');
    expect(html).toContain('· 00:11');
    expect(html).toContain('· $0.04');
    expect(html).toContain('claude/sonnet');
    expect(html).toContain('high effort');
    expect(html).toContain('ran claude-haiku-5-5');
    expect(html).toContain('· 3t');
    expect(html).toContain('tokens 12K in / 300 out');
    expect(html).toContain('· 2 tool calls');
    expect(html).toContain('decision=</span>launch');
    expect(html).toContain('route=</span>plan');
    expect(html).toContain('b=</span>true');
    expect(html).not.toContain('c=</span>');
    expect(html).toContain('+1 more');
  });

  test('folds quick nodes into one row that still holds every node’s anchor', () => {
    const quick = (
      nodeId: string,
      seconds: number,
      transition: 'completed' | 'skipped'
    ): RunEvent[] => [
      {
        ...nodeStarted,
        id: `${nodeId}-s`,
        nodeId,
        nodeName: nodeId,
        timestamp: `2026-10-02T10:00:0${seconds.toString()}.000Z`,
      },
      {
        ...nodeStarted,
        id: `${nodeId}-e`,
        nodeId,
        nodeName: nodeId,
        transition,
        durationMs: transition === 'completed' ? 900 : null,
        timestamp: `2026-10-02T10:00:0${seconds.toString()}.500Z`,
      },
    ];
    const html = renderLog({
      events: [
        ...quick('start', 1, 'completed'),
        ...quick('pick', 2, 'skipped'),
        ...quick('facts', 3, 'completed'),
      ],
      nodes: [
        { node_id: 'start', state: 'completed' },
        { node_id: 'pick', state: 'skipped' },
        { node_id: 'facts', state: 'completed' },
      ],
    });
    expect(html).toContain('<details');
    expect(html).toContain('3 steps · 2 done in under 5 s · 1 skipped');
    for (const id of ['start', 'pick', 'facts'])
      expect(html).toContain(`id="node-transition-${id}"`);
  });
});

test('RunStream shows a row whose type an older Archon wrote and this one no longer lists', () => {
  const event = toRunEvent({
    id: 'retired',
    workflow_run_id: 'r1',
    event_type: 'parallel_agent_started',
    step_index: null,
    step_name: null,
    data: { agent: 'RETIRED-MARKER' },
    created_at: '2026-10-02T10:00:00.000Z',
  });
  const html = renderLog({ events: [event] }, { showSystem: true });
  expect(html).toContain('parallel_agent_started');
  expect(html).toContain('RETIRED-MARKER');
});

describe('RunStream cleanup warnings', () => {
  test.each([false, true])('renders full normalized warning with showSystem=%s', showSystem => {
    const warnings = [
      'Some process outside the run process group still holds output; it was not signalled.',
      `Retain the checkout. ${'Inspection detail. '.repeat(30)}Use lsof on the checkout before retrying abandonment.`,
    ];
    const event = toRunEvent({
      id: 'warning',
      workflow_run_id: 'r1',
      event_type: 'workflow_cleanup_warning',
      step_index: null,
      step_name: null,
      data: { warnings },
      created_at: '2026-10-02T10:00:00.000Z',
    });
    const html = renderLog({ events: [event] }, { showSystem });
    for (const warning of warnings) expect(html).toContain(warning);
    expect(html).not.toContain('Waiting for first event');
  });
});

test.each([
  { scope: 'own', cost: 0.03, formatted: '0.03' },
  { scope: 'own', cost: 0.036, formatted: '0.03' },
  { scope: 'total', cost: 0.00006, formatted: '0.0000' },
] as const)(
  'RunStream labels persisted partial cost as a floor (%j)',
  ({ scope, cost, formatted }) => {
    const event = toRunEvent({
      id: 'cost',
      workflow_run_id: 'r1',
      event_type: 'node_completed',
      step_index: null,
      step_name: 'grp',
      cost_scope: scope,
      data: { cost_usd: cost, cost_partial: true },
      created_at: '2026-10-02T10:00:00.000Z',
    });
    const html = renderLog({ events: [event], nodes: [{ node_id: 'grp', state: 'completed' }] });
    expect(html).toContain(`· ${scope === 'total' ? 'total ' : ''}at least $${formatted}`);
  }
);

test('a sub-run that completed is a link to its page, under the step that started it', () => {
  const html = renderLog({
    events: [nodeStarted, completed()],
    nodes: [{ node_id: 'implement', state: 'completed' }],
    subRuns: [
      { id: 'part-run', workflow: 'part', status: 'completed', nodeId: 'implement', index: 0 },
    ],
  });
  expect(html).toContain('href="/console/p/project-1/r/part-run"');
  expect(html).toContain('Completed');
});
