/**
 * A workflow's graph as the console draws it: steps, and boxes that hold steps. A box is a loop
 * or an included workflow, and opens in place. `lib/run-graph.ts` builds a run's from what the
 * server sends.
 */

import type { components } from '@/lib/api.generated';
import type { LoopRound, RoundPath, RunNodeState } from './event';

type ServedNode = components['schemas']['WorkflowRunGraph']['nodes'][number];

/** A node's kind as the server serves it, on the pack graph and a run's graph. */
export type WorkflowNodeKind = ServedNode['kind'];

export type WorkflowNodeStatus = RunNodeState['state'];

/** What the console reads of a node of the workflow a run ran. */
export type WorkflowGraphNode = Pick<
  ServedNode,
  'id' | 'kind' | 'dependsOn' | 'loopGroup' | 'blocks' | 'maxIterations'
>;

export interface GraphStep {
  type: 'step';
  id: string;
  kind: WorkflowNodeKind;
  dependsOn: readonly string[];
  /** The loop whose body holds the step; null at the top. */
  loopGroup: string | null;
  status: WorkflowNodeStatus;
  /** The paused run waits at this step, in the round shown. */
  waiting: boolean;
  /** The round the step is shown in; null at the top, or in a loop with no round yet. */
  round: RoundPath | null;
}

interface GraphBoxBase {
  type: 'box';
  /** Names the box among its neighbours and remembers whether it is open. */
  key: string;
  dependsOn: readonly string[];
  /** The ids a `dependsOn` beside the box reaches it by. */
  members: readonly string[];
  open: boolean;
  /** The box is closed and holds the step a paused run waits at, in the round shown. */
  waiting: boolean;
  items: readonly GraphItem[];
}

/** A loop, showing one of its rounds. Its state is its own node's, as the engine reports it. */
export interface LoopBox extends GraphBoxBase {
  box: 'loop';
  node: GraphStep;
  /** The rounds the operator can choose from: this loop's, inside the round shown around it. */
  rounds: readonly LoopRound[];
  shown: LoopRound | null;
  /** The shown round was chosen; otherwise the box follows the current round. */
  chosen: boolean;
  limit: number | undefined;
}

/** An included workflow. The engine keeps no state for one, so the box shows none. */
export interface IncludeBox extends GraphBoxBase {
  box: 'include';
  include: string;
  workflow: string;
}

export type GraphItem = GraphStep | LoopBox | IncludeBox;
