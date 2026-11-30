/**
 * The run log's controls, mounted: "Show N more", the "What it said" control that expands a
 * turn's calls in place, a tool row opening onto its full command, and the toolbar's filter. The static
 * renders in `RunStream.test.tsx` cover what each state shows.
 */
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { installDom, type Mounted } from '../factory/test-dom.test-helpers';
import type { ProviderEventRecord } from '../lib/provider-events';
import { buildRunLog, type LogFilter, type RunLogInput } from '../lib/run-log';
import type { NodeTransitionEvent } from '../primitives/event';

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
    skipReason: null,
    skipExpr: null,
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
  knownPaths: [],
  selectedNodeId: null,
  showSystem: false,
  waitingNodeId: null,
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
    />
  );
  await act(async () => button(mounted?.container as HTMLElement, 'What it said').click());
  await act(async () => button(mounted?.container as HTMLElement, 'Tool calls').click());
  expect(chosen).toEqual(['said', 'tools']);
});
