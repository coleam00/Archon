import { STORED_LOOP_KIND } from '@archon/paths/stored-loop-kind';
import { isWorkflowExecutionInterruption } from '../../../execution-interruption';
import { NodeEventWriteError } from '../../../node-event-write';
import type { ReadExecutionEvent } from '../../../node-record-reader';
import type { NodeExecutionResult } from '../../../node-record-serialization';
import type { FailureSource } from '../../../executor-shared';
import type { LoopCheckpoint, NodeExecutionRecord } from '../../../schemas/node-execution';
import type {
  DagNode,
  LoopNode,
  NodeOutput,
  SessionCursor,
  WaitNode,
  WorkflowWaitContext,
} from '../../../schemas';
import {
  isWorkflowWaitContext,
  loopRoundOutputNodes,
  loopSoleTerminalSink,
} from '../../../schemas';
import type { ModelAliasPreset, TierName } from '../../../model-validation';
import { getLog } from '../../log';
import { RunSourceUnreadableError } from '../../node-source';
import type { RunLayersContext, SequentialSessionCursor } from '../../run-context';

export type LoopResult = NodeExecutionResult &
  (
    | ({ state: 'failed'; loopIterations: number } & FailureSource)
    | { state: Exclude<NodeExecutionResult['state'], 'failed'> }
  ) & {
    suspensionPoint?: 'wait' | 'iteration';
    /** Set with `suspensionPoint: 'iteration'`. */
    loopCheckpoint?: LoopCheckpoint;
    /** The iteration limit the loop ran out at; set only when it exhausted. */
    maxIterations?: number;
    /** Owner branches a completed loop's export gave up (`resolveLoopExport`). */
    sessionDroppedBranches?: string[];
    /** What a completed nested loop carried into its enclosing body (`publishLoopExports`). */
    sessionExports?: Record<string, SessionCursor>;
  };

export interface LoopProgress {
  usage: Pick<NodeExecutionResult, 'costUsd' | 'costPartial' | 'tokens' | 'tokensUnknown'>;
  lastStartedIteration: number;
}

/**
 * The latest execution record of each body node, by body node id, in each round of one loop
 * invocation. A round that ran again keeps only its last run's records.
 */
export type BodyRounds = ReadonlyMap<number, ReadonlyMap<string, ReadExecutionEvent>>;

/**
 * The round a failed, interrupted or operator-paused loop invocation stopped in, read from
 * its body rows.
 */
export interface InterruptedIteration {
  iteration: number;
  /** Every body node finished in it, so its body does not run again. */
  finished: boolean;
  /**
   * The round's completion check already ran and did not pass, so it does not run again: the
   * loop failed because it ran out of rounds, or an operator paused it after the round.
   */
  checked: boolean;
  /** The conversation an operator's pause kept; a failure or kill keeps none. */
  session?: SequentialSessionCursor;
  rounds: BodyRounds;
}

/**
 * Where a loop starts. Two resume shapes are recognized:
 *  - a body terminal wait this loop owns; its answer flows to the next iteration via
 *    `$LOOP_PREV.<waitId>.output`, like any other body node's output.
 *  - a loop that failed, was interrupted outside any pause, or was paused by an operator
 *    between two rounds (`interruptedRound`):
 *    earlier rounds stay done and the rounds already used count against max_iterations.
 *    max_iterations is raised to the round the run reached, which an answer authorized.
 *    A round whose body did not finish runs again in full, with `$LOOP_PREV` read from
 *    the round before. A round whose body finished re-runs only its completion check, unless
 *    that is known to have run (`checked`), and the loop goes on to the next round.
 */
export interface LoopResume {
  loopOwnedWaitMeta: Extract<WorkflowWaitContext, { owner: typeof STORED_LOOP_KIND }> | undefined;
  isEscalatedWaitResume: boolean;
  /**
   * Set only for the failure, kill or operator-pause shape; `done` means the round does not
   * run again.
   */
  interruptedRound: (Omit<InterruptedIteration, 'rounds'> & { done: boolean }) | undefined;
  /** Named owner sessions of body nodes that resume a session context; undefined when none do. */
  bodySessionCursors: Map<string, SessionCursor> | undefined;
  bodySessionCursorAncestry: Map<string, Map<string, SessionCursor>>;
  /** The iteration the run paused, failed or was interrupted in. */
  resumeIteration: number;
  startIteration: number;
  iterationLimit: number;
}

/** What one loop execution holds fixed across its iterations. */
export interface LoopRun {
  ctx: RunLayersContext;
  node: LoopNode;
  bodyNodes: readonly DagNode[];
  /**
   * This loop's OWN persisted step_name — namespaced by any enclosing loop so nested
   * loops compose (e.g. `outer.inner`); '' → node.id at the top level (#2090).
   */
  stepName: string;
  /**
   * Body nodes are namespaced under THIS loop's (already-namespaced) step name so the
   * prefix composes across nested loops: `<enclosing>.<groupId>.<bodyNodeId>`.
   */
  bodyStepNamePrefix: string;
  /**
   * THIS loop's immediate body ids: the resume snapshot is keyed by them, and until_bash
   * resolves `$LOOP_PREV` against them (#2142).
   */
  directBodyIds: Set<string>;
  msgContext: { workflowId: string; nodeName: string };
  execution: NodeExecutionRecord;
  /** Progress retained by the caller when the body throws. */
  progress: LoopProgress;
  workflowProvider: string | undefined;
  workflowModel: string | undefined;
  workflowTier: TierName | undefined;
  workflowPreset: ModelAliasPreset | undefined;
  resume: LoopResume;
}

/** What a loop carries from one iteration to the next. */
export interface LoopState {
  /** The previous iteration's body outputs, for $LOOP_PREV.*; undefined on iteration 1. */
  loopPrevOutputs: Map<string, NodeOutput> | undefined;
  lastOutput: string;
  /**
   * The terminal sink's structured payload for the same iteration (#2637) — tracked
   * beside the text so the loop's completed NodeOutput carries the logical value.
   */
  lastStructuredOutput: unknown;
  /**
   * Loop-level session cursor: threaded across iterations when fresh_context is false
   * (so a body AI node resumes the prior iteration's session), reset to undefined when
   * fresh_context is true or on iteration 1. runLayers mutates the iteration's copy in
   * place each call.
   */
  lastSequentialSession: SequentialSessionCursor | undefined;
}

/**
 * Only a sole terminal wait can resume through its enclosing loop.
 * The loader rejects other placements, which have no unambiguous owner.
 */
export function findLoopTerminalSuspendNode(bodyNodes: readonly DagNode[]): WaitNode | undefined {
  const sink = loopSoleTerminalSink(bodyNodes);
  return sink?.kind === 'wait' ? sink : undefined;
}

/** An iteration's output: the first completed, non-empty one among its output nodes. */
export function loopIterationOutput(
  bodyNodes: readonly DagNode[],
  outputs: ReadonlyMap<string, NodeOutput>
): NodeOutput | undefined {
  return loopRoundOutputNodes(bodyNodes)
    .map(n => outputs.get(n.id))
    .find(o => o?.state === 'completed' && o.output.trim().length > 0);
}

/** Interruptions that leave the loop's lifecycle, and its round's, to run recovery. */
export function leftToRecovery(error: unknown): boolean {
  return (
    isWorkflowExecutionInterruption(error) ||
    error instanceof NodeEventWriteError ||
    error instanceof RunSourceUnreadableError
  );
}

export function logLoopIterationEventError(nodeId: string, err: Error, iteration: number): void {
  getLog().error({ err, nodeId, iteration }, 'loop.iteration_event_failed');
}

export async function ownsTerminalWait(
  run: LoopRun,
  iteration: number,
  bodyWaitId: string
): Promise<boolean> {
  const boundary = run.ctx.containerPause;
  const wait =
    boundary === undefined
      ? (await run.ctx.deps.store.getWorkflowRun(run.ctx.workflowRun.id))?.metadata.wait
      : boundary.selected?.kind === 'wait'
        ? boundary.selected.context
        : undefined;
  return (
    isWorkflowWaitContext(wait) &&
    wait.owner === STORED_LOOP_KIND &&
    wait.nodeId === run.node.id &&
    wait.bodyWaitId === bodyWaitId &&
    wait.iteration === iteration
  );
}
