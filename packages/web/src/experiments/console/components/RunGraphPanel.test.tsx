import { afterEach, expect, test } from 'bun:test';
import { act, useState, type ReactElement } from 'react';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';
import type { LoopRound, RoundPath, RunNodeState } from '../primitives/event';
import type { WaitingStep } from '../primitives/run';
import type { WorkflowGraphNode, WorkflowNodeKind } from '../primitives/workflow-graph';
import { installDom } from '../factory/test-dom.test-helpers';

const { mount } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { RunGraphPanel } = await import('./RunGraphPanel');

/** The glyph each kind draws. The first eight are the console's from before kinds were served. */
const GLYPHS: Record<WorkflowNodeKind, string> = {
  prompt: '·',
  command: '/',
  bash: '$',
  script: '⧉',
  approval: '◈',
  wait: '◷',
  loop: '↻',
  cancel: '⊘',
  workflow: '↳',
  loop_group: '⟲',
  compose_fan_out: '⋔',
};

const top = { dependsOn: [], loopGroup: null, blocks: [] };

/** The panel under a page that keeps the chosen round and the open boxes, as the run page does. */
function Graph({
  nodes = [],
  loopRounds = [],
  waitingStep = null,
  ended = false,
}: {
  nodes?: RunNodeState[];
  loopRounds?: LoopRound[];
  waitingStep?: WaitingStep | null;
  ended?: boolean;
}): ReactElement {
  const [round, setRound] = useState<RoundPath | null>(null);
  const [openBoxes, setOpenBoxes] = useState<ReadonlyMap<string, boolean>>(new Map());
  return (
    <RunGraphPanel
      runId="run-1"
      knownPaths={[]}
      nodes={nodes}
      loopRounds={loopRounds}
      round={round}
      onRoundChange={setRound}
      waitingStep={waitingStep}
      ended={ended}
      openBoxes={openBoxes}
      onToggleBox={(key, open) => setOpenBoxes(boxes => new Map(boxes).set(key, open))}
      live={false}
      selectedNodeId={null}
      onNodeSelect={() => undefined}
    />
  );
}

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  invalidate('run-graph');
});

test("the run graph draws each node under the kind the server served, with that kind's glyph", async () => {
  const kinds = Object.keys(GLYPHS) as WorkflowNodeKind[];
  const graph: WorkflowGraphNode[] = kinds.map(kind => ({ ...top, id: `n-${kind}`, kind }));
  set(K.runGraph('run-1', null), graph);

  const mounted = await mount(<Graph />);
  unmount = mounted.unmount;

  const drawn = [...mounted.container.querySelectorAll('[data-step]')].map(button => ({
    id: button.getAttribute('data-step'),
    title: button.getAttribute('title'),
    glyph: button.querySelector('span')?.textContent,
  }));
  expect(drawn).toEqual(
    kinds.map(kind => ({
      id: `n-${kind}`,
      // The console shows the word the author wrote.
      title: `n-${kind} · ${kind === 'loop_group' ? 'loop' : kind} · pending`,
      glyph: GLYPHS[kind],
    }))
  );
  // No two kinds share a glyph.
  expect(new Set(Object.values(GLYPHS)).size).toBe(kinds.length);
});

test('a loop opens in place at its current round, and an earlier round shows its own states', async () => {
  const body = { ...top, loopGroup: 'rounds' };
  set(K.runGraph('run-1', null), [
    { ...top, id: 'rounds', kind: 'loop_group', maxIterations: 24 },
    {
      ...body,
      id: 'rounds.pr__open',
      kind: 'bash',
      blocks: [{ include: 'rounds.pr', workflow: 'pr' }],
    },
    { ...body, id: 'rounds.ask', kind: 'wait', dependsOn: ['rounds.pr__open'] },
  ] satisfies WorkflowGraphNode[]);
  const path = (iteration: number): RoundPath => [{ groupId: 'rounds', iteration }];
  const mounted = await mount(
    <Graph
      // The run's own state for a step is its last one, from the round before.
      nodes={[
        { node_id: 'rounds', state: 'running' },
        { node_id: 'rounds.pr__open', state: 'running' },
        { node_id: 'rounds.ask', state: 'completed' },
      ]}
      loopRounds={[
        {
          loop_group_path: path(1),
          nodes: [
            { node_id: 'rounds.pr__open', state: 'failed', started_at: '2026-10-05T10:00:00Z' },
            { node_id: 'rounds.ask', state: 'completed', started_at: '2026-10-05T10:01:00Z' },
          ],
        },
        {
          loop_group_path: path(2),
          nodes: [
            { node_id: 'rounds.pr__open', state: 'running', started_at: '2026-10-05T10:02:00Z' },
          ],
        },
      ]}
      waitingStep={{ nodeId: 'rounds.pr__open', loopPath: path(2) }}
    />
  );
  unmount = mounted.unmount;
  const { container } = mounted;
  const titles = (): (string | null)[] =>
    [...container.querySelectorAll('button')].map(b => b.getAttribute('title'));
  const loop = (): HTMLButtonElement | null => container.querySelector('[data-step="rounds"]');

  // Closed, the loop says its round and that the run waits inside it.
  expect(titles()).toEqual(['rounds · loop · waiting']);
  expect(loop()?.textContent).toContain('Round 2 of 24');

  await act(async () => loop()?.click());
  expect(titles()).toEqual([
    'rounds · loop · running',
    'rounds.pr · includes pr',
    'rounds.pr__open · bash · waiting',
    'rounds.ask · wait · pending',
  ]);
  // The include and the step after it are joined: `rounds.ask` depends on a step in the box.
  expect(container.querySelectorAll('svg path[stroke-width="1.5"]')).toHaveLength(1);

  // Closing the include hides its step, and opening it again shows it.
  const include = (): HTMLButtonElement | null => container.querySelector('[title^="rounds.pr ·"]');
  await act(async () => include()?.click());
  expect(titles()).not.toContain('rounds.pr__open · bash · waiting');
  await act(async () => include()?.click());
  expect(titles()).toContain('rounds.pr__open · bash · waiting');

  const select = container.querySelector('select');
  if (!select) throw new Error('Missing round choice');
  await act(async () => {
    select.value = '1';
    const event = document.createEvent('Event');
    event.initEvent('change', true, true);
    select.dispatchEvent(event);
  });
  expect(titles()).toEqual([
    'rounds · loop · running',
    'rounds.pr · includes pr',
    'rounds.pr__open · bash · failed',
    'rounds.ask · wait · completed',
  ]);
});

test('on a run that has ended, what the engine still reports as running reads as not finished', async () => {
  set(K.runGraph('run-1', null), [
    { ...top, id: 'plan', kind: 'prompt' },
    { ...top, id: 'hold', kind: 'bash' },
    { ...top, id: 'rounds', kind: 'loop_group' },
    { ...top, id: 'rounds.fix', kind: 'prompt', loopGroup: 'rounds' },
  ] satisfies WorkflowGraphNode[]);
  const mounted = await mount(
    <Graph
      ended
      nodes={[
        { node_id: 'plan', state: 'completed' },
        { node_id: 'hold', state: 'running' },
        { node_id: 'rounds', state: 'running' },
      ]}
      loopRounds={[
        {
          loop_group_path: [{ groupId: 'rounds', iteration: 1 }],
          nodes: [{ node_id: 'rounds.fix', state: 'running', started_at: '2026-10-05T10:00:00Z' }],
        },
      ]}
    />
  );
  unmount = mounted.unmount;
  const { container } = mounted;
  const titles = (): (string | null)[] =>
    [...container.querySelectorAll('button')].map(b => b.getAttribute('title'));
  const closed = [
    'plan · prompt · completed',
    'hold · bash · not finished',
    'rounds · loop · not finished',
  ];
  expect(titles()).toEqual(closed);
  const loop = container.querySelector<HTMLButtonElement>('[data-step="rounds"]');
  await act(async () => loop?.click());
  expect(titles()).toEqual([...closed, 'rounds.fix · prompt · not finished']);
});
