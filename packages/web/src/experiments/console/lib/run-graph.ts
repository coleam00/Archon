/**
 * The drawing of a run's graph: the served nodes as steps and boxes, each with the state the
 * engine reports for it. The top level takes the run's node states. Inside a loop every state
 * comes from the round shown, never from the run's: a step the round has not reached still has
 * its state from the round before there.
 */
import type {
  GraphItem,
  GraphStep,
  IncludeBox,
  LoopBox,
  WorkflowGraphNode,
} from '../primitives/workflow-graph';
import type { LoopRound, RoundPath, RunNodeState } from '../primitives/event';
import type { WaitingStep } from '../primitives/run';
import { nodeLook } from './node-look';
import { isSameRound, isWithin, roundsOf, shownRound } from './loop-rounds';

export interface RunGraphInput {
  graphNodes: readonly WorkflowGraphNode[];
  /** The engine's node states (`run.nodes`). */
  nodes: readonly RunNodeState[];
  loopRounds: readonly LoopRound[];
  /** The round the operator chose; null follows the current one. */
  round: RoundPath | null;
  waitingStep: WaitingStep | null;
  /** The run has ended. */
  ended: boolean;
  /** The boxes the operator opened or closed, by key. */
  openBoxes: ReadonlyMap<string, boolean>;
}

/** One level of the graph: the whole workflow, or the body of a loop in one round. */
interface Level {
  states: ReadonlyMap<string, RunNodeState['state']>;
  /** The round shown; null at the top, or in a loop with no round yet. */
  round: RoundPath | null;
}

function statesOf(nodes: readonly RunNodeState[]): Level['states'] {
  return new Map(nodes.map(n => [n.node_id, n.state]));
}

export function buildRunGraph(input: RunGraphInput): GraphItem[] {
  const top = input.graphNodes.filter(n => n.loopGroup === null);
  return levelItems(input, top, 0, { states: statesOf(input.nodes), round: null });
}

/**
 * The items of `nodes`, which are all inside the same `depth` includes: a step or a loop for a
 * node no further include brought in, and one box for the nodes of each that did.
 */
function levelItems(
  input: RunGraphInput,
  nodes: readonly WorkflowGraphNode[],
  depth: number,
  level: Level
): GraphItem[] {
  const items: GraphItem[] = [];
  const drawn = new Set<string>();
  for (const node of nodes) {
    const block = node.blocks[depth];
    if (block === undefined) {
      items.push(
        node.kind === 'loop_group' ? loopBox(input, node, level) : step(input, node, level)
      );
    } else if (!drawn.has(block.include)) {
      drawn.add(block.include);
      const members = nodes.filter(n => n.blocks[depth]?.include === block.include);
      items.push(includeBox(input, block, members, levelItems(input, members, depth + 1, level)));
    }
  }
  return items;
}

function step(input: RunGraphInput, node: WorkflowGraphNode, level: Level): GraphStep {
  const { waitingStep, ended } = input;
  return {
    type: 'step',
    id: node.id,
    kind: node.kind,
    dependsOn: node.dependsOn,
    loopGroup: node.loopGroup,
    // A node the engine has not listed has not been reached, which it reports as `pending`.
    look: nodeLook(level.states.get(node.id) ?? 'pending', {
      waiting:
        waitingStep !== null &&
        waitingStep.nodeId === node.id &&
        isSameRound(waitingStep.loopPath ?? [], level.round ?? []),
      ended,
    }),
    round: level.round,
  };
}

function loopBox(input: RunGraphInput, node: WorkflowGraphNode, level: Level): LoopBox {
  // A loop inside a loop with no round yet has none either.
  const reached = node.loopGroup === null || level.round !== null;
  const rounds = reached
    ? roundsOf(node.id, input.graphNodes, input.loopRounds, level.round ?? [])
    : [];
  const shown = shownRound(rounds, input.round);
  const chosen =
    shown !== null && input.round !== null && isWithin(input.round, shown.loop_group_path);
  const body = input.graphNodes.filter(n => n.loopGroup === node.id);
  // A body node repeats the includes its loop sits in.
  const items = levelItems(input, body, node.blocks.length, {
    states: statesOf(shown?.nodes ?? []),
    round: shown?.loop_group_path ?? null,
  });
  const key = `loop:${node.id}`;
  const open = input.openBoxes.get(key) ?? chosen;
  return {
    type: 'box',
    box: 'loop',
    key,
    node: step(input, node, level),
    dependsOn: node.dependsOn,
    members: [node.id],
    open,
    waiting: !open && items.some(holdsWait),
    items,
    rounds,
    shown,
    chosen,
    limit: node.maxIterations,
  };
}

function includeBox(
  input: RunGraphInput,
  { include, workflow }: WorkflowGraphNode['blocks'][number],
  nodes: readonly WorkflowGraphNode[],
  items: readonly GraphItem[]
): IncludeBox {
  const members = nodes.map(n => n.id);
  const key = `include:${include}`;
  // Open unless closed: an included workflow's steps belong to the workflow that ran.
  const open = input.openBoxes.get(key) ?? true;
  return {
    type: 'box',
    box: 'include',
    key,
    include,
    workflow,
    dependsOn: nodes.flatMap(n => n.dependsOn),
    members,
    open,
    waiting: !open && items.some(holdsWait),
    items,
  };
}

function holdsWait(item: GraphItem): boolean {
  return item.type === 'step'
    ? item.look === 'waiting'
    : item.waiting || item.items.some(holdsWait);
}
