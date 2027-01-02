/**
 * The run log's controls, mounted: "Show N more", the "What it said" control that expands a
 * turn's calls in place, a tool row opening onto its full command, and the toolbar's filter. The static
 * renders in `RunStream.test.tsx` cover what each state shows.
 */
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { installDom, type Mounted } from '../factory/test-dom.test-helpers';
import type { ProviderEventRecord } from '../lib/provider-events';
import {
  buildRunLog,
  pairProviderToolCalls,
  type LogFilter,
  type RunLogInput,
} from '../lib/run-log';
import type { NodeTransitionEvent } from '../primitives/event';
import type { Message } from '../primitives/message';

const { mount } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { RunStream } = await import('./RunStream');
const { StreamToolbar } = await import('./StreamToolbar');
const { ToolCallItem } = await import('./ToolCallItem');
const { StreamContextProvider } = await import('../lib/stream-context');

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

function transition(
  nodeId: string,
  type: NodeTransitionEvent['transition'],
  timestamp: string,
  durationMs: number | null = null
): NodeTransitionEvent {
  return {
    id: `${nodeId}-${type}`,
    runId: 'r1',
    kind: 'node_transition',
    timestamp,
    nodeId,
    nodeName: nodeId,
    transition: type,
    durationMs,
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
}

/** Six finished calls under one turn of a completed `implement` node. */
const input: Omit<RunLogInput, 'filter'> = {
  messages: [],
  events: [
    transition('implement', 'started', '2026-10-02T10:00:02.000Z'),
    transition('implement', 'completed', '2026-10-02T10:01:02.000Z', 60_000),
  ],
  nodes: [{ node_id: 'implement', state: 'completed' }],
  loopRounds: [],
  round: null,
  providerEvents: new Map([
    [
      'implement',
      Array.from({ length: 6 }, (_, i): ProviderEventRecord[] => [
        {
          runId: 'r1',
          stepName: 'implement',
          attemptId: 'a1',
          seq: i * 2,
          observedAt: '2026-10-02T10:00:03.000Z',
          event: {
            type: 'tool_call',
            toolCallId: `t${i.toString()}`,
            name: 'Bash',
            rawInput: { command: 'true', description: `Call number ${i.toString()}` },
          },
        },
        {
          runId: 'r1',
          stepName: 'implement',
          attemptId: 'a1',
          seq: i * 2 + 1,
          observedAt: '2026-10-02T10:00:04.000Z',
          event: { type: 'tool_call_update', toolCallId: `t${i.toString()}`, status: 'completed' },
        },
      ]).flat(),
    ],
  ]),
  subRuns: [],
  knownPaths: [],
  selectedNodeId: null,
  showSystem: false,
  waitingNodeId: null,
  ended: true,
};

async function mountLog(filter: LogFilter): Promise<HTMLElement> {
  const log = buildRunLog({ ...input, filter });
  mounted = await mount(
    <StreamContextProvider value={{ runStartedAt: '2026-10-02T10:00:00.000Z' }}>
      <RunStream
        entries={log.entries}
        filter={filter}
        showSystem={false}
        fullPaths={false}
        knownPaths={[]}
        projectId={null}
        live={false}
      />
    </StreamContextProvider>
  );
  return mounted.container;
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(b => b.textContent === label);
  if (found === undefined) throw new Error(`no button "${label}"`);
  return found;
}

const shownCalls = (container: HTMLElement): number =>
  (container.textContent?.match(/Call number \d/g) ?? []).length;

test('"Show 2 more" reveals the rest of a long turn, and "Show fewer" hides them again', async () => {
  const container = await mountLog('all');
  expect(shownCalls(container)).toBe(4);
  await act(async () => button(container, 'Show 2 more').click());
  expect(shownCalls(container)).toBe(6);
  await act(async () => button(container, 'Show fewer').click());
  expect(shownCalls(container)).toBe(4);
});

test('"What it said" expands a turn’s calls in place', async () => {
  const container = await mountLog('said');
  expect(shownCalls(container)).toBe(0);
  await act(async () => button(container, '6 tool calls · 6.0 s').click());
  expect(shownCalls(container)).toBe(4);
});

test('a log row opens onto the full recorded command', async () => {
  const command = 'cd "C:/ws/task-1" && git status --short';
  mounted = await mount(
    <StreamContextProvider value={{ runStartedAt: '2026-10-02T10:00:00.000Z' }}>
      <ToolCallItem
        call={{ name: 'Bash', input: { command, description: 'Check the tree' } }}
        timestamp="2026-10-02T10:00:01.000Z"
        variant="log"
        knownPaths={[{ kind: 'worktree', path: 'C:/ws/task-1' }]}
      />
    </StreamContextProvider>
  );
  const container = mounted.container;
  expect(container.textContent).not.toContain(command);
  await act(async () => container.querySelector('button')?.click());
  expect(container.textContent).toContain(command);
});

test('a run-record refusal shows its tool and discloses the provider reason', async () => {
  const record = {
    runId: 'r1',
    stepName: 'implement',
    attemptId: 'a1',
    observedAt: '2026-10-02T10:00:01.000Z',
  };
  const events: ProviderEventRecord[] = [
    { ...record, seq: 0, event: { type: 'tool_call', toolCallId: 'denied-id', name: 'Bash' } },
    {
      ...record,
      seq: 1,
      event: {
        type: 'tool_call_update',
        toolCallId: 'denied-id',
        status: 'failed',
        refused: true,
        output: 'Provider policy denied this call',
      },
    },
  ];
  const paired = pairProviderToolCalls(new Map([['implement', events]]));
  const tool = paired[0];
  if (tool === undefined) throw new Error('missing paired tool');
  mounted = await mount(
    <StreamContextProvider value={{ runStartedAt: record.observedAt }}>
      <ToolCallItem call={tool.call} timestamp={tool.timestamp} variant="log" />
    </StreamContextProvider>
  );
  const container = mounted.container;
  expect(container.textContent).toContain('Bash');
  expect(container.textContent).toContain('refused');
  expect(container.textContent).not.toContain('Provider policy denied this call');
  await act(async () => container.querySelector('button')?.click());
  expect(container.textContent).toContain('Provider policy denied this call');
});

/** A message as an engine stored it before it marked its sends. */
const stored = (
  id: string,
  content: string,
  timestamp: string,
  toolCalls: Message['toolCalls'] = []
): Message => ({
  id,
  role: 'assistant',
  content,
  timestamp,
  toolCalls,
  error: null,
  files: [],
  category: null,
  dispatch: null,
  workflowResult: null,
  nodeText: null,
  engineNotice: false,
});

async function mountRun(run: Omit<RunLogInput, 'filter'>, filter: LogFilter): Promise<HTMLElement> {
  await mounted?.unmount();
  const log = buildRunLog({ ...run, filter });
  mounted = await mount(
    <StreamContextProvider value={{ runStartedAt: '2026-10-02T10:00:00.000Z' }}>
      <RunStream
        entries={log.entries}
        filter={filter}
        showSystem={false}
        fullPaths={false}
        knownPaths={[]}
        projectId={null}
        live={false}
      />
    </StreamContextProvider>
  );
  return mounted.container;
}

/** A log row has its own time in the gutter beside it; a nested call hangs on a guide line. */
const isLogRow = (el: Element | null | undefined): boolean =>
  el != null &&
  el.closest('.border-l') === null &&
  el.parentElement?.previousElementSibling?.tagName === 'TIME';

/** The tool row whose text holds `label`, as the element `isLogRow` reads. */
const callRow = (container: HTMLElement, label: string): Element | null | undefined =>
  [...container.querySelectorAll('button')].find(b => b.textContent?.includes(label))
    ?.parentElement;

test('an older run draws the calls between its messages as log rows, not under the message before them', async () => {
  // Recorded before the engine marked its sends: the turns between messages have no text.
  const call = (seq: number, name: string, second: number): ProviderEventRecord => ({
    runId: 'r1',
    stepName: 'implement',
    attemptId: 'a1',
    seq,
    observedAt: `2026-10-02T10:00:${second.toString()}.000Z`,
    event: { type: 'tool_call', toolCallId: name, name, rawInput: { description: `${name} it` } },
  });
  const older: Omit<RunLogInput, 'filter'> = {
    ...input,
    messages: [
      stored('m1', 'I will read the issue.', '2026-10-02T10:00:10.000Z'),
      stored('m2', 'The tree is clean.', '2026-10-02T10:00:30.000Z'),
    ],
    providerEvents: new Map([
      ['implement', [call(0, 'Read', 5), call(1, 'Grep', 6), call(2, 'Bash', 20)]],
    ]),
  };
  const all = await mountRun(older, 'all');
  const text = all.textContent ?? '';
  expect(text.indexOf('I will read the issue.')).toBeLessThan(text.indexOf('Bash it'));
  expect(isLogRow(callRow(all, 'Bash it'))).toBe(true);

  const said = await mountRun(older, 'said');
  expect(isLogRow(button(said, '1 tool call'))).toBe(true);
});

test('an older run whose calls are stored only on its messages draws them as log rows too', async () => {
  // No provider-event calls: each call is in the metadata of the message stored after it.
  // `m0` falls before any node, so it stays a card; `m1` is a turn of `implement`.
  const older: Omit<RunLogInput, 'filter'> = {
    ...input,
    providerEvents: new Map(),
    messages: [
      stored('m0', 'Setting up.', '2026-10-02T10:00:01.000Z', [
        { name: 'Glob', input: { description: 'Glob it' } },
      ]),
      stored('m1', 'Done.', '2026-10-02T10:00:20.000Z', [
        { name: 'Bash', input: { description: 'Bash it' } },
      ]),
    ],
  };

  const all = await mountRun(older, 'all');
  const text = all.textContent ?? '';
  expect(text.indexOf('Bash it')).toBeLessThan(text.indexOf('Done.'));
  expect(isLogRow(callRow(all, 'Bash it'))).toBe(true);
  expect(isLogRow(callRow(all, 'Glob it'))).toBe(true);

  const said = await mountRun(older, 'said');
  const controls = [...said.querySelectorAll('button')].filter(
    b => b.textContent === '1 tool call'
  );
  expect(controls).toHaveLength(2);
  expect(controls.every(isLogRow)).toBe(true);
});

test('a stored record with calls and no text draws its calls and no empty Agent card', async () => {
  // Web persistence can open a segment with a tool call before any text arrives. `m0` falls
  // before any node, `m1` inside `implement`, which it joins.
  const older: Omit<RunLogInput, 'filter'> = {
    ...input,
    providerEvents: new Map(),
    messages: [
      stored('m0', '', '2026-10-02T10:00:01.000Z', [
        { name: 'Glob', input: { description: 'Glob it' } },
      ]),
      stored('m1', '', '2026-10-02T10:00:20.000Z', [
        { name: 'Bash', input: { description: 'Bash it' } },
      ]),
      stored('m2', 'Done.', '2026-10-02T10:00:30.000Z'),
    ],
  };
  const log = buildRunLog({ ...older, filter: 'all' });
  // Only "Done." counts, and it is a turn of `implement`, not a card.
  expect(log.messageCount).toBe(1);
  expect(log.entries.some(e => e.kind === 'message')).toBe(false);
  const implement = log.entries.find(e => e.kind === 'section');
  expect(implement?.kind === 'section' ? implement.turns.flatMap(t => t.items).length : 0).toBe(1);

  const all = await mountRun(older, 'all');
  expect(all.textContent).not.toContain('Agent');
  expect(isLogRow(callRow(all, 'Bash it'))).toBe(true);
  expect(isLogRow(callRow(all, 'Glob it'))).toBe(true);

  const said = await mountRun(older, 'said');
  expect(said.textContent).not.toContain('Agent');
  const controls = [...said.querySelectorAll('button')].filter(
    b => b.textContent === '1 tool call'
  );
  expect(controls).toHaveLength(2);
  expect(controls.every(isLogRow)).toBe(true);
});

test('the toolbar filter selects what the log shows', async () => {
  const chosen: LogFilter[] = [];
  mounted = await mount(
    <StreamToolbar
      view="log"
      onChangeView={() => undefined}
      logFilter="all"
      onChangeLogFilter={next => chosen.push(next)}
      showFullPaths={false}
      onToggleFullPaths={() => undefined}
      showSystem={false}
      onToggleSystem={() => undefined}
      toolCallCount={6}
      messageCount={0}
      artifactCount={null}
      nodeOptions={[]}
      selectedNodeId={null}
      onSelectNode={() => undefined}
      round={null}
      onClearRound={() => undefined}
    />
  );
  await act(async () => button(mounted?.container as HTMLElement, 'What it said').click());
  await act(async () => button(mounted?.container as HTMLElement, 'Tool calls').click());
  expect(chosen).toEqual(['said', 'tools']);
});
