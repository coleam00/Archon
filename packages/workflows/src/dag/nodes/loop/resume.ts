import { STORED_LOOP_KIND } from '@archon/paths/stored-loop-kind';
import { attemptSpend } from '../../../run-budget';
import { executeWaitNode } from '../wait/wait';
import { snapshotBodySessionCursorAncestry } from '../../pause';
import { readRunStatusAtBoundary } from '../../run-control';
import { nodeInvocationKey, parseNodeInvocationKey } from '../../../node-record-reader';
import type { NodeInvocation } from '../../../schemas/node-execution';
import type { DagNode, LoopNode, NodeOutput, WorkflowWaitContext } from '../../../schemas';
import {
  bodySessionCursorsSchema,
  bodySessionCursorAncestrySchema,
  type BodySessionCursorAncestry,
  type SessionCursor,
} from '../../../schemas';
import { isWorkflowWaitContext, isLoopNode, isNodeContextSame } from '../../../schemas';
import { isAttentionExpiry } from '../../../schemas/run-wait';
import type { RunLayersContext, SequentialSessionCursor } from '../../run-context';
import {
  exportableSources,
  exportedSessionKey,
  ownsBodySessionCursor,
  sourcesResumedWithin,
} from '../../resume-lineage';
import { restoredNodeOutput } from '../../resume-state';
import {
  findLoopTerminalSuspendNode,
  ownsTerminalWait,
  loopIterationOutput,
  type LoopResult,
  type LoopProgress,
  type InterruptedIteration,
  type LoopResume,
  type LoopRun,
  type LoopState,
} from './loop-state';
import { loopUntilBash } from './until-bash';
import { completeLoop, outputOf, settleRound } from './iteration';
import { restorePreviousIteration } from './previous-iteration';
import { ownerCursorsFromRounds } from './sessions';

interface ResumeShape {
  loopOwnedWaitMeta: Extract<WorkflowWaitContext, { owner: typeof STORED_LOOP_KIND }> | undefined;
  ownerInvocationKey: string;
  restoredAncestry: BodySessionCursorAncestry | undefined;
  /** A wait recorded for this node id, whatever its owner or shape. */
  rawLoopWait: boolean;
  isEscalatedWaitResume: boolean;
}

/**
 * Detect loop resume; see {@link LoopResume} for the shapes.
 * Records the iteration the pause already started in `progress` before any restoration
 * that can reject the persisted pause, so that failure reports it.
 */
export function readLoopResume(
  ctx: RunLayersContext,
  node: LoopNode,
  bodyNodes: readonly DagNode[],
  stepName: string,
  progress: LoopProgress,
  interrupted: InterruptedIteration | undefined
): LoopResume {
  const { ownerInvocationKey, enclosingPauseFrame } = readPausedInvocation(ctx, node, stepName);
  progress.lastStartedIteration = enclosingPauseFrame?.iteration ?? 0;
  const shape = detectResumeShape(ctx, node, ownerInvocationKey);
  const { loopOwnedWaitMeta, isEscalatedWaitResume } = shape;
  const resumeIteration = loopOwnedWaitMeta?.iteration ?? 0;
  if (isEscalatedWaitResume) progress.lastStartedIteration = resumeIteration;
  // Leaf rows already own prior spend; only its completeness proof carries into this segment.
  progress.usage.costPartial = hasIncompleteLoopCost(ctx, ownerInvocationKey);
  const { startIteration, restoredIteration, interruptedRound } = startOf(
    { ...shape, resumeIteration, enclosingPauseFrame, interrupted },
    progress
  );
  const bodySessionCursors = restoreBodySessionCursors(node, bodyNodes, {
    ...shape,
    enclosingPauseFrame,
    interrupted,
    startIteration,
  });
  // max_iterations bounds autonomous work. An answer authorizes one fresh iteration even
  // after that bound: resuming an attention wait, which did no work while paused. An expiry
  // does not: nobody answered, so the loop would run a round at every deadline without end.
  const answered =
    isEscalatedWaitResume &&
    loopOwnedWaitMeta?.kind === 'attention' &&
    !isAttentionExpiry(loopOwnedWaitMeta);
  // The limit is at least the round the run reached: an answer authorized that round, so a
  // failed or killed round re-runs, and a finished one reports the limit it ran under.
  // Round + 1 still starts above it and needs a fresh answer.
  const maxIterations = Math.max(node.loop.max_iterations, interruptedRound?.iteration ?? 0);
  return {
    loopOwnedWaitMeta,
    isEscalatedWaitResume,
    bodySessionCursors,
    bodySessionCursorAncestry: withOwnCursors(ctx, shape.ownerInvocationKey, bodySessionCursors),
    interruptedRound,
    resumeIteration: restoredIteration,
    startIteration,
    iterationLimit: answered ? Math.max(maxIterations, startIteration) : maxIterations,
  };
}

/**
 * The iteration a loop starts at, and the iteration it resumes from. Every pause shape
 * keeps its own start; a failure or kill outside a pause, and an operator's pause between
 * rounds, continue from the round the loop stopped in. A wait of another loop, which can
 * pause the run while this one stops beside it, says nothing about this one.
 */
function startOf(
  shape: Pick<ResumeShape, 'isEscalatedWaitResume'> & {
    resumeIteration: number;
    enclosingPauseFrame: { iteration: number } | undefined;
    interrupted: InterruptedIteration | undefined;
  },
  progress: LoopProgress
): {
  startIteration: number;
  restoredIteration: number;
  interruptedRound: LoopResume['interruptedRound'];
} {
  const { isEscalatedWaitResume, resumeIteration, enclosingPauseFrame, interrupted } = shape;
  const paused = { restoredIteration: resumeIteration, interruptedRound: undefined };
  if (isEscalatedWaitResume) return { ...paused, startIteration: resumeIteration + 1 };
  if (enclosingPauseFrame !== undefined)
    return { ...paused, startIteration: enclosingPauseFrame.iteration };
  if (interrupted === undefined) return { ...paused, startIteration: 1 };
  progress.lastStartedIteration = interrupted.iteration;
  const { iteration, finished, checked, session } = interrupted;
  const done = checked || finished;
  return {
    startIteration: done ? iteration + 1 : iteration,
    restoredIteration: iteration,
    interruptedRound: { iteration, finished, checked, session, done },
  };
}

/**
 * Finish the round a kill or failure interrupted after its body finished: re-run its
 * completion check against its restored outputs. Undefined when the loop goes on to the
 * next round. A round whose check already ran (`checked`) is not checked again.
 */
export async function completeInterruptedRound(
  run: LoopRun,
  roundOutputs: Map<string, NodeOutput>
): Promise<LoopResult | undefined> {
  const round = run.resume.interruptedRound;
  if (round?.done !== true || round.checked) return undefined;
  const completed = await resumedCompletion(run, roundOutputs);
  if (typeof completed !== 'boolean') return completed;
  if (!completed) return undefined;
  return completeLoop(
    run,
    outputOf(loopIterationOutput(run.bodyNodes, roundOutputs)),
    run.resume.resumeIteration
  );
}

function hasIncompleteLoopCost(ctx: RunLayersContext, ownerInvocationKey: string): boolean {
  const saved = ctx.unfinishedInvocations?.get(ownerInvocationKey);
  return (
    saved !== undefined &&
    saved.runId === ctx.workflowRun.id &&
    saved.node.kind === STORED_LOOP_KIND &&
    nodeInvocationKey(saved.path, saved.invocation.loopPath) === ownerInvocationKey &&
    attemptSpend(saved).kind === 'unavailable'
  );
}

/** Every enclosing invocation needs a frame, even when it owns no sessions. */
function withOwnCursors(
  ctx: RunLayersContext,
  ownerInvocationKey: string,
  bodySessionCursors: Map<string, SessionCursor> | undefined
): Map<string, Map<string, SessionCursor>> {
  const bodySessionCursorAncestry = new Map(ctx.bodySessionCursorAncestry);
  bodySessionCursorAncestry.set(ownerInvocationKey, bodySessionCursors ?? new Map());
  return bodySessionCursorAncestry;
}

function detectResumeShape(
  ctx: RunLayersContext,
  node: LoopNode,
  ownerInvocationKey: string
): ResumeShape {
  const rawWait = ctx.workflowRun.metadata?.wait;
  const loopWaitMeta = isWorkflowWaitContext(rawWait) ? rawWait : undefined;
  const loopOwnedWaitMeta = loopWaitMeta?.owner === STORED_LOOP_KIND ? loopWaitMeta : undefined;
  const rawAncestry = loopOwnedWaitMeta?.bodySessionCursorAncestry;
  const restoredAncestry =
    rawAncestry === undefined ? undefined : bodySessionCursorAncestrySchema.parse(rawAncestry);
  const matchesOwnerInvocation =
    restoredAncestry === undefined || Object.hasOwn(restoredAncestry, ownerInvocationKey);
  return {
    loopOwnedWaitMeta,
    ownerInvocationKey,
    restoredAncestry,
    rawLoopWait:
      typeof rawWait === 'object' &&
      rawWait !== null &&
      'nodeId' in rawWait &&
      rawWait.nodeId === node.id,
    isEscalatedWaitResume: matchesOwnerInvocation && loopOwnedWaitMeta?.nodeId === node.id,
  };
}

/** This invocation's identity, and the paused wait's frame for it, if any. */
function readPausedInvocation(
  ctx: RunLayersContext,
  node: LoopNode,
  stepName: string
): {
  ownerInvocationKey: string;
  enclosingPauseFrame: { groupId: string; iteration: number } | undefined;
} {
  const ownerInvocationKey = nodeInvocationKey(stepName, ctx.loopPath);
  return {
    ownerInvocationKey,
    enclosingPauseFrame: enclosingPauseFrameOf(
      ctx,
      node,
      stepName,
      waitPauseLoopPath(ctx.workflowRun.metadata?.wait),
      ownerInvocationKey
    ),
  };
}

/**
 * The loop path of a loop-owned wait, from its persisted ancestry. {@link withOwnCursors}
 * adds one key per enclosing loop invocation, so the key with the longest loop path is the
 * owner loop's, and its loop path is the frames that enclose the owner. Undefined for a wait
 * without ancestry: nothing else persisted names the iterations it paused in.
 */
function waitPauseLoopPath(rawWait: unknown): NodeInvocation['loopPath'] | undefined {
  if (!isWorkflowWaitContext(rawWait) || rawWait.owner !== STORED_LOOP_KIND) return undefined;
  if (rawWait.bodySessionCursorAncestry === undefined) return undefined;
  let ownerLoopPath: NodeInvocation['loopPath'] = [];
  for (const key of Object.keys(rawWait.bodySessionCursorAncestry)) {
    const { loopPath } = parseNodeInvocationKey(key);
    if (loopPath.length > ownerLoopPath.length) ownerLoopPath = loopPath;
  }
  return [...ownerLoopPath, { groupId: rawWait.nodeId, iteration: rawWait.iteration }];
}

/** The paused wait's loop-path frame for THIS loop invocation, when it paused inside it. */
function enclosingPauseFrameOf(
  ctx: RunLayersContext,
  node: LoopNode,
  stepName: string,
  pauseLoopPath: NodeInvocation['loopPath'] | undefined,
  ownerInvocationKey: string
): { groupId: string; iteration: number } | undefined {
  const pauseFrame = pauseLoopPath?.[ctx.loopPath.length];
  return pauseFrame?.groupId === node.id &&
    nodeInvocationKey(stepName, pauseLoopPath?.slice(0, ctx.loopPath.length) ?? []) ===
      ownerInvocationKey
    ? pauseFrame
    : undefined;
}

/**
 * Restore the owner sessions of body nodes that resume an enclosing source or declare
 * `context: same`, and the exports of direct nested loops, from the pause this run
 * resumes or an enclosing loop's pause frame, or after a failure or kill from the records
 * of the rounds that do not run again. A `same` node with no restored cursor
 * starts its first round. Undefined when nothing in the body resumes or continues a
 * session context; a loop whose consumers all resume same-body sources still
 * returns an (empty) map so a nested pause resumes inside the paused iteration.
 */
function restoreBodySessionCursors(
  node: LoopNode,
  bodyNodes: readonly DagNode[],
  shape: ResumeShape & {
    enclosingPauseFrame: { iteration: number } | undefined;
    interrupted: InterruptedIteration | undefined;
    startIteration: number;
  }
): Map<string, SessionCursor> | undefined {
  if (sourcesResumedWithin(node).size === 0 && !bodyNodes.some(n => isNodeContextSame(n.context)))
    return undefined;
  const bodyNodeIds = new Set(bodyNodes.map(n => n.id));
  // Owner cursors, and the exports of direct nested loops, which a pause carries with them.
  const ownerIds = new Set([
    ...bodyNodes.filter(n => ownsBodySessionCursor(n, bodyNodeIds)).map(n => n.id),
    ...bodyNodes.flatMap(n =>
      isLoopNode(n) ? exportableSources(n).map(s => exportedSessionKey(n.id, s)) : []
    ),
  ]);
  if (shape.rawLoopWait && !shape.isEscalatedWaitResume) {
    throw new Error(
      `Loop '${node.id}' cannot restore named owner sessions: invalid loop wait state.`
    );
  }
  const restoredOwnerCursors = shape.restoredAncestry?.[shape.ownerInvocationKey];
  if (
    !shape.isEscalatedWaitResume &&
    restoredOwnerCursors === undefined &&
    shape.enclosingPauseFrame === undefined
  ) {
    return shape.interrupted === undefined
      ? new Map()
      : ownerCursorsFromRounds(node, bodyNodes, shape.interrupted.rounds, shape.startIteration);
  }
  const bodySessionCursors = new Map<string, SessionCursor>();
  const parsed = bodySessionCursorsSchema.safeParse(
    restoredOwnerCursors ?? pausedBodySessionCursors(shape)
  );
  if (!parsed.success) {
    throw new Error(
      `Loop '${node.id}' cannot restore named owner sessions: missing or invalid bodySessionCursors.`
    );
  }
  for (const [id, cursor] of Object.entries(parsed.data)) {
    if (!ownerIds.has(id))
      throw new Error(`Loop '${node.id}' has an unknown restored session owner '${id}'.`);
    bodySessionCursors.set(id, cursor);
  }
  return bodySessionCursors;
}

/** The cursors the resumed wait itself recorded, before ancestry snapshots existed. */
function pausedBodySessionCursors(shape: ResumeShape): unknown {
  if (!shape.isEscalatedWaitResume || shape.restoredAncestry !== undefined) return undefined;
  return shape.loopOwnedWaitMeta?.bodySessionCursors;
}

/**
 * Resume the body's terminal wait this loop paused on. Returns the loop's result while
 * the run is paused again; otherwise records the wait's output where the restored
 * iteration's body outputs are read from, and returns undefined.
 */
export async function resumeTerminalWait(run: LoopRun): Promise<LoopResult | undefined> {
  const { ctx, node, bodyStepNamePrefix, resume } = run;
  const terminalNode = findLoopTerminalSuspendNode(run.bodyNodes);
  if (terminalNode?.kind !== 'wait') {
    throw new Error(`Loop '${node.id}' resumed with wait state but has no terminal wait`);
  }
  const { resumeIteration, loopOwnedWaitMeta, bodySessionCursors } = resume;
  const waitOutput = await executeWaitNode(
    {
      ...ctx,
      nodeOutputs: new Map([...ctx.nodeOutputs, ...(restoreLoopPrevOutputs(run) ?? [])]),
      stepNamePrefix: bodyStepNamePrefix,
      nodeInvocation: undefined,
      loopPath: [...ctx.loopPath, { groupId: node.id, iteration: resumeIteration }],
    },
    terminalNode,
    {
      groupId: node.id,
      iteration: resumeIteration,
      sessionId: loopOwnedWaitMeta?.sessionId ?? null,
      sessionProvider: loopOwnedWaitMeta?.sessionProvider ?? null,
      ...(bodySessionCursors !== undefined
        ? { bodySessionCursors: Object.fromEntries(bodySessionCursors) }
        : {}),
      ...snapshotBodySessionCursorAncestry(resume.bodySessionCursorAncestry),
    }
  );
  const status = await readRunStatusAtBoundary(ctx.deps.store, ctx.workflowRun.id, node.id);
  if (ctx.containerPause?.publish !== undefined || status === 'paused') {
    return {
      state: 'running',
      output: '',
      loopIterations: resumeIteration,
      ...run.progress.usage,
      ...((await ownsTerminalWait(run, resumeIteration, terminalNode.id))
        ? { suspensionPoint: 'wait' as const }
        : {}),
    };
  }
  ctx.nodeOutputs.set(bodyStepNamePrefix + terminalNode.id, waitOutput);
  return undefined;
}

/**
 * Restore the body-output snapshot $LOOP_PREV.* reads, for the resumed iteration
 * (#2748). The pause boundary discards the loop's local state, but the last
 * iteration's direct body-node outputs already survive as persisted
 * `<groupId>.<bodyId>` node_completed rows — the outer `nodeOutputs` was ALREADY
 * pre-populated from them (the run's resume pre-population in restoreRunState, itself
 * sourced from getDagResumeSnapshot's #2726/#2732 bounded-rows + spill/rehydrate
 * read), keyed by that full step name. Re-key to the bare body id so
 * the loop scope finds them exactly as it would mid-loop.
 */
export function restoreLoopPrevOutputs(run: LoopRun): Map<string, NodeOutput> | undefined {
  const { ctx, bodyNodes, bodyStepNamePrefix } = run;
  const restoredLoopPrevOutputs = new Map<string, NodeOutput>();
  const bodyNodesById = new Map(bodyNodes.map(n => [n.id, n]));
  for (const id of run.directBodyIds) {
    const prior = ctx.nodeOutputs.get(bodyStepNamePrefix + id);
    if (!prior) continue;
    // The terminal wait's own output can still be `running`; it must not become completed.
    restoredLoopPrevOutputs.set(
      id,
      prior.state === 'completed' ? restoredNodeOutput(bodyNodesById.get(id), prior) : prior
    );
  }
  // Kept as an empty-map guard for clarity only — loopPrevRefToken reads via
  // `loopPrevOutputs?.get(id)`, so an empty Map and undefined are indistinguishable
  // to every consumer; this has no behavioral effect either way.
  return restoredLoopPrevOutputs.size > 0 ? restoredLoopPrevOutputs : undefined;
}

/**
 * #2707 step 3: an escalated wait-terminated-body resume might already be "done" — the
 * answer, just reconstructed (the same restoration #2748 built for $LOOP_PREV), may
 * satisfy the loop's own until_bash. Advancing blindly to iteration+1 would start a
 * whole new iteration (re-running the body's pre-wait work) while ignoring an answer that
 * already meant "stop". Re-run the same completion check the normal per-iteration path
 * runs, fed from the reconstructed data instead of a fresh runLayers call: resume
 * re-enters at the iteration boundary, so the pre-wait body nodes' already-produced
 * outputs are safe to reuse as-is.
 *
 * Not complete returns undefined: startIteration is already iteration+1, so the
 * iterations proceed into a genuinely fresh one, exactly as for any other resume.
 */
export async function completeEscalatedResume(
  run: LoopRun,
  currentBodyOutputs: Map<string, NodeOutput> | undefined
): Promise<LoopResult | undefined> {
  const { resume, bodyNodes } = run;
  if (!resume.isEscalatedWaitResume) return undefined;
  if (currentBodyOutputs === undefined) return undefined;
  const terminalNode = findLoopTerminalSuspendNode(bodyNodes);
  if (terminalNode === undefined || !currentBodyOutputs.has(terminalNode.id)) return undefined;
  const completed = await resumedCompletion(run, currentBodyOutputs);
  if (typeof completed !== 'boolean') return completed;
  if (!completed) return undefined;
  return completeLoop(
    run,
    outputOf(loopIterationOutput(bodyNodes, currentBodyOutputs)),
    resume.resumeIteration
  );
}

async function resumedCompletion(
  run: LoopRun,
  currentBodyOutputs: Map<string, NodeOutput>
): Promise<boolean | LoopResult> {
  return settleRound(run, run.resume.resumeIteration, async () => {
    const previousBodyOutputs = await restorePreviousIteration(run);
    const completed = await resumedUntilBash(run, currentBodyOutputs, previousBodyOutputs);
    return typeof completed === 'boolean' ? completed : completed.failed;
  });
}

function resumedUntilBash(
  run: LoopRun,
  currentBodyOutputs: Map<string, NodeOutput>,
  previousBodyOutputs: Map<string, NodeOutput>
): Promise<boolean | { failed: LoopResult }> {
  const { ctx } = run;
  return loopUntilBash(run, run.resume.resumeIteration, {
    references: {
      nodeOutputs: new Map([...ctx.nodeOutputs, ...currentBodyOutputs]),
      loopBodyScopes: [
        ...ctx.loopBodyScopes,
        {
          loopPrevOutputs: previousBodyOutputs,
          outputFileDir: ctx.artifactsDir,
          knownBodyIds: run.directBodyIds,
          directBodyIds: run.directBodyIds,
        },
      ],
    },
    loopPrevOutput: loopIterationOutput(run.bodyNodes, previousBodyOutputs)?.output ?? '',
  });
}

/**
 * The state the first iteration starts from. A resumed loop continues from the
 * iteration it paused in; that iteration's restored body outputs give until_bash its
 * LOOP_PREV_OUTPUT.
 */
export function initialLoopState(
  run: LoopRun,
  loopPrevOutputs: Map<string, NodeOutput> | undefined
): LoopState {
  const { resume, bodyNodes } = run;
  const prevResult =
    loopPrevOutputs === undefined ? undefined : loopIterationOutput(bodyNodes, loopPrevOutputs);
  return {
    loopPrevOutputs,
    ...outputOf(prevResult),
    lastSequentialSession: resumedSequentialSession(resume),
  };
}

/**
 * After a wait or an operator's pause, restore the cursor persisted at pause time so
 * fresh_context: false continues the pre-pause conversation. The provider tag must be
 * restored WITH the session id (#1992) — a pause that lacks it restores fresh, so an
 * untagged cursor is never threaded into a different provider.
 */
function resumedSequentialSession(resume: LoopResume): SequentialSessionCursor | undefined {
  if (resume.interruptedRound !== undefined) return resume.interruptedRound.session;
  const { loopOwnedWaitMeta } = resume;
  const resumedLoopSessionId = loopOwnedWaitMeta?.sessionId;
  const resumedLoopSessionProvider = loopOwnedWaitMeta?.sessionProvider;
  return resume.isEscalatedWaitResume &&
    typeof resumedLoopSessionId === 'string' &&
    typeof resumedLoopSessionProvider === 'string'
    ? { sessionId: resumedLoopSessionId, provider: resumedLoopSessionProvider }
    : undefined;
}
