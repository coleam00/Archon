import { loopBodyAdmission } from '../../interaction-admission';
import { planGraph } from '../../graph-plan';
import { loopBodyScope } from '../../dag/loop-scope';
import { exhaustionVerdict, loopCompletedNotice } from '../../dag/nodes/loop/completion';
import { loopIterationOutput } from '../../dag/nodes/loop/loop-state';
import { loopBodyModelScope, resolveNodeModelScope } from '../../node-model-resolution';
import {
  canSuspend,
  definedOutputPaths,
  type DagNode,
  type LoopNode,
  type NodeOutput,
  type SessionCursor,
} from '../../schemas';
import {
  firstOperationalFailure,
  recordSkipped,
  recordFailed,
  recordsStructuredOutput,
  withResolution,
  dryRunHandle,
  type DryRunContext,
  type DryRunSessionScope,
} from '../context';
import {
  exportableSources,
  exportedSessionKey,
  loopExports,
  isExportedSessionKey,
  lineageAt,
  resolveResumeLineage,
  sourcesResumedWithin,
  type ResumeLineage,
} from '../../dag/resume-lineage';
import type { LoopCheck } from '../schemas';
import { evaluateLoopCompletion, type SimulatedCompletion } from '../until-bash';
import { simulateNodes } from '../simulate';
import { nodeTypeName } from '../../node-type-name';

export async function simulateLoop(
  node: LoopNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  const bodyNodes = node.loop.nodes;
  // The executor builds the body's per-iteration context from the loop's OWN resolved
  // provider and model (dag/dispatch.ts), so the body must simulate against those rather
  // than the enclosing workflow's scope. Everything the executor leaves alone — the
  // workflow-level effort and options — stays as it is. Reporting fields that describe
  // where the inherited model came from travel with it, or a body node would be
  // attributed to a tier it did not resolve through.
  const bodyScope = loopBodyModelScope(
    ctx.scope,
    resolveNodeModelScope(node, ctx.scope, ctx.assistantModels, ctx.aiProfile)
  );
  // Swap the scope and loop snapshot on the context the body is given rather than handing
  // it a copy. `halted` is the one scalar a nested simulation writes back — a gate inside
  // the body sets it — so a spread copy would swallow a pause and let the run continue past
  // it. Restoring in `finally` keeps the loop's own trace entry on the enclosing scope and
  // nests correctly when a body contains another loop.
  const outerAdmission = ctx.interactionAdmission;
  const outerScope = ctx.scope;
  const outerLoopPrevOutputs = ctx.loopPrevOutputs;
  const outerLoopBodyScopes = ctx.loopBodyScopes;
  const outerLoopPath = ctx.loopPath;
  const outerSessions = ctx.sessionScope;
  const entry = loopEntryLineages(node, outputs, outerSessions);
  const bodyCursors = new Map<string, SessionCursor>();
  let loopPrevOutputs: Map<string, NodeOutput> | undefined;
  let lastOutput: NodeOutput = { state: 'completed', output: '' };
  let lastCheck: LoopCheck | undefined;
  for (let current = 1; current <= node.loop.max_iterations; current++) {
    loopPrevOutputs ??= new Map();
    const iterScope = loopBodyScope(bodyNodes, loopPrevOutputs, ctx.artifactsDir);
    const bodyPlan = planGraph(bodyNodes);
    const bodyOutputs = new Map(outputs);
    ctx.scope = bodyScope;
    ctx.loopPrevOutputs = loopPrevOutputs;
    ctx.loopBodyScopes = [...outerLoopBodyScopes, iterScope];
    ctx.loopPath = [...outerLoopPath, { groupId: node.id, iteration: current }];
    ctx.sessionScope = {
      nodes: bodyNodes,
      entry,
      handles: bodyHandles(outerSessions),
      bodyCursors,
    };
    try {
      ctx.interactionAdmission = loopBodyAdmission(outerAdmission);
      await simulateNodes(bodyPlan, bodyOutputs, ctx, current);
    } finally {
      ctx.interactionAdmission = outerAdmission;
      ctx.scope = outerScope;
      ctx.loopPrevOutputs = outerLoopPrevOutputs;
      ctx.loopBodyScopes = outerLoopBodyScopes;
      ctx.loopPath = outerLoopPath;
      ctx.sessionScope = outerSessions;
    }
    loopPrevOutputs = bodyOutputs;
    const iterationResult: NodeOutput = loopIterationOutput(bodyNodes, bodyOutputs) ?? {
      state: 'completed',
      output: '',
    };
    const failed = bodyNodes.some(body => bodyOutputs.get(body.id)?.state === 'failed');
    if (failed) {
      recordFailed(
        node,
        outputs,
        ctx,
        `Loop body failed at iteration ${String(current)}`,
        undefined,
        iteration
      );
      return;
    }
    if (ctx.halted) return;
    // A parallel peer may already have failed the run; probe no further.
    if (firstOperationalFailure(ctx.trace)) return;
    const origin = outerAdmission?.failure();
    if (origin !== undefined && canSuspend(node)) {
      recordSkipped(
        node,
        outputs,
        ctx,
        'loop body failed',
        { kind: 'upstream_failed', origin },
        iteration
      );
      return;
    }
    const previousOutput = lastOutput;
    lastOutput = loopOutput(
      node,
      iterationResult,
      bodyNodes.find(body => bodyOutputs.get(body.id) === iterationResult),
      ctx
    );
    const loopCompletion = await evaluateLoopCompletion(
      node,
      {
        iteration: current,
        output: iterationResult,
        previous: previousOutput,
        loopBodyScopes: [...outerLoopBodyScopes, iterScope],
      },
      bodyOutputs,
      ctx
    );
    if (loopCompletion.kind !== 'incomplete') {
      const reason = completionReason(loopCompletion, current);
      recordCompleted(node, outputs, ctx, { reason, lastOutput, iteration, bodyCursors });
      return;
    }
    lastCheck = loopCompletion.check;
  }
  const { completes, reason } = exhaustedLoop(node, lastCheck);
  if (completes)
    recordCompleted(node, outputs, ctx, { reason, lastOutput, iteration, bodyCursors, lastCheck });
  else recordFailed(node, outputs, ctx, reason, undefined, iteration, { lastCheck });
}

/** Per source a node inside the loop resumes, the lineage the loop is reached with. */
function loopEntryLineages(
  node: LoopNode,
  outputs: ReadonlyMap<string, NodeOutput>,
  scope: DryRunSessionScope
): Map<string, ResumeLineage> {
  const lineages = new Map<string, ResumeLineage>();
  for (const sourceId of sourcesResumedWithin(node)) {
    lineages.set(
      sourceId,
      lineageAt(
        scope.nodes,
        node.id,
        sourceId,
        key => dryRunHandle(key, outputs, scope) !== undefined,
        scope.entry.get(sourceId)
      )
    );
  }
  return lineages;
}

/** What a body may fork: everything the enclosing scope may, its body exports included. */
function bodyHandles(scope: DryRunSessionScope): Map<string, SessionCursor> {
  const handles = new Map(scope.handles);
  for (const [key, cursor] of scope.bodyCursors ?? []) {
    if (isExportedSessionKey(key)) handles.set(key, cursor);
  }
  return handles;
}

/** A completed loop's exports, published where the executor publishes them. */
function publishLoopExports(
  node: LoopNode,
  bodyCursors: ReadonlyMap<string, SessionCursor>,
  outputs: ReadonlyMap<string, NodeOutput>,
  scope: DryRunSessionScope
): void {
  const { exports } = loopExports(node, bodyCursors, sourceId => {
    const { forkKey } = resolveResumeLineage(
      scope.nodes,
      node.id,
      sourceId,
      key => dryRunHandle(key, outputs, scope) !== undefined,
      scope.entry.get(sourceId)
    );
    return dryRunHandle(forkKey, outputs, scope);
  });
  // An export replaces whatever an earlier invocation of the loop exported.
  for (const sourceId of exportableSources(node)) {
    scope.handles.delete(exportedSessionKey(node.id, sourceId));
    scope.bodyCursors?.delete(exportedSessionKey(node.id, sourceId));
  }
  for (const { key, sourceId, cursor } of exports) {
    scope.handles.set(key, cursor);
    if (!scope.nodes.some(n => n.id === sourceId)) scope.bodyCursors?.set(key, cursor);
  }
}

/** A round's result as the loop's own; `producer` is the body node that gave it. */
function loopOutput(
  node: LoopNode,
  output: NodeOutput,
  producer: DagNode | undefined,
  ctx: DryRunContext
): NodeOutput {
  const declaredOutputPaths = definedOutputPaths(node);
  const result: NodeOutput = {
    state: 'completed',
    output: output.output,
    ...(declaredOutputPaths !== undefined ? { declaredOutputPaths } : {}),
    // Not truthiness: a structured `null` is a value.
    ...(producer !== undefined &&
    recordsStructuredOutput(producer) &&
    'structuredOutput' in output &&
    output.structuredOutput !== undefined
      ? { structuredOutput: output.structuredOutput }
      : {}),
  };
  if (ctx.generatedOutputs.has(output)) ctx.generatedOutputs.add(result);
  return result;
}

/** A loop that completed: its exports, its output and its trace entry. */
function recordCompleted(
  node: LoopNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  ended: {
    reason: string;
    lastOutput: NodeOutput;
    iteration: number | undefined;
    bodyCursors: ReadonlyMap<string, SessionCursor>;
    /** Only when the loop ran out of iterations. */
    lastCheck?: LoopCheck | undefined;
  }
): void {
  const { reason, lastOutput, iteration, bodyCursors, lastCheck } = ended;
  publishLoopExports(node, bodyCursors, outputs, ctx.sessionScope);
  outputs.set(node.id, lastOutput);
  ctx.trace.push({
    nodeId: node.id,
    nodeType: nodeTypeName(node),
    state: 'completed',
    reason,
    output: lastOutput.output,
    ...(iteration ? { iteration } : {}),
    ...(lastCheck ? { lastCheck } : {}),
    ...withResolution(node, ctx),
  });
}

/**
 * How a loop that ran out of rounds ends, decided and worded by the run, and how its last
 * executed check exited.
 */
function exhaustedLoop(
  node: LoopNode,
  lastCheck: LoopCheck | undefined
): { completes: boolean; reason: string } {
  const { max_iterations: limit } = node.loop;
  const verdict = exhaustionVerdict(node, { startIteration: 1, iterationLimit: limit });
  const completes = verdict.kind === 'complete';
  const said = completes
    ? loopCompletedNotice(node, verdict.iterations, verdict.exhaustedAt)
    : verdict.message;
  const exit = lastCheck && ` (until_bash last exited ${String(lastCheck.exitCode)})`;
  return { completes, reason: `${said}${exit ?? ''}` };
}

/** Trace reason for a round that finished its loop. */
function completionReason(
  completion: Exclude<SimulatedCompletion, { kind: 'incomplete' }>,
  iterations: number
): string {
  const n = String(iterations);
  return completion.kind === 'bash'
    ? `until_bash completed after ${n} iteration(s)`
    : `assumed complete after ${n} iteration(s) — 'until_bash' is not executed in a dry run`;
}
