import { loopBodyAdmission } from '../../interaction-admission';
import { planGraph } from '../../graph-plan';
import { loopBodyScope } from '../../dag/loop-scope';
import { loopGroupIterationOutput } from '../../dag/nodes/loop-group/loop-group-state';
import { loopGroupBodyModelScope, resolveNodeModelScope } from '../../node-model-resolution';
import {
  canSuspend,
  type DagNode,
  type LoopGroupNode,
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
  groupExports,
  isExportedSessionKey,
  lineageAt,
  resolveResumeLineage,
  sourcesResumedWithin,
  type ResumeLineage,
} from '../../dag/resume-lineage';
import { completionReason, unmetCompletionReason } from '../loop-completion';
import type { LoopCheck } from '../schemas';
import { evaluateLoopCompletion } from '../until-bash';
import { simulateNodes } from '../simulate';
import { nodeTypeName } from '../../node-type-name';

export async function simulateLoopGroup(
  node: LoopGroupNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  const bodyNodes = node.loop_group.nodes;
  // The executor builds the body's per-iteration context from the group's OWN resolved
  // provider and model (dag/dispatch.ts), so the body must simulate against those rather
  // than the enclosing workflow's scope. Everything the executor leaves alone — the
  // workflow-level effort and options — stays as it is. Reporting fields that describe
  // where the inherited model came from travel with it, or a body node would be
  // attributed to a tier it did not resolve through.
  const bodyScope = loopGroupBodyModelScope(
    ctx.scope,
    resolveNodeModelScope(node, ctx.scope, ctx.assistantModels, ctx.aiProfile)
  );
  // Swap the scope and loop snapshot on the context the body is given rather than handing
  // it a copy. `halted` is the one scalar a nested simulation writes back — a gate inside
  // the body sets it — so a spread copy would swallow a pause and let the run continue past
  // it. Restoring in `finally` keeps the group's own trace entry on the enclosing scope and
  // nests correctly when a body contains another loop_group.
  const outerAdmission = ctx.interactionAdmission;
  const outerScope = ctx.scope;
  const outerLoopPrevOutputs = ctx.loopPrevOutputs;
  const outerLoopBodyScopes = ctx.loopBodyScopes;
  const outerLoopGroupPath = ctx.loopGroupPath;
  const outerSessions = ctx.sessionScope;
  const entry = groupEntryLineages(node, outputs, outerSessions);
  const bodyCursors = new Map<string, SessionCursor>();
  let loopPrevOutputs: Map<string, NodeOutput> | undefined;
  let lastOutput: NodeOutput = { state: 'completed', output: '' };
  let lastCheck: LoopCheck | undefined;
  for (let current = 1; current <= node.loop_group.max_iterations; current++) {
    loopPrevOutputs ??= new Map();
    const iterScope = loopBodyScope(bodyNodes, loopPrevOutputs, ctx.artifactsDir);
    const bodyPlan = planGraph(bodyNodes);
    const bodyOutputs = new Map(outputs);
    ctx.scope = bodyScope;
    ctx.loopPrevOutputs = loopPrevOutputs;
    ctx.loopBodyScopes = [...outerLoopBodyScopes, iterScope];
    ctx.loopGroupPath = [...outerLoopGroupPath, { groupId: node.id, iteration: current }];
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
      ctx.loopGroupPath = outerLoopGroupPath;
      ctx.sessionScope = outerSessions;
    }
    loopPrevOutputs = bodyOutputs;
    const iterationResult: NodeOutput = loopGroupIterationOutput(bodyNodes, bodyOutputs) ?? {
      state: 'completed',
      output: '',
    };
    const failed = bodyNodes.some(body => bodyOutputs.get(body.id)?.state === 'failed');
    if (failed) {
      recordFailed(
        node,
        outputs,
        ctx,
        `Loop group body failed at iteration ${String(current)}`,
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
    lastOutput = groupOutput(
      iterationResult,
      bodyNodes.find(body => bodyOutputs.get(body.id) === iterationResult),
      ctx
    );
    const groupCompletion = await evaluateLoopCompletion(
      node,
      iterationResult,
      bodyOutputs,
      ctx,
      previousOutput,
      [...outerLoopBodyScopes, iterScope]
    );
    if (groupCompletion.kind !== 'incomplete') {
      publishGroupExports(node, bodyCursors, outputs, ctx.sessionScope);
      outputs.set(node.id, lastOutput);
      ctx.trace.push({
        nodeId: node.id,
        nodeType: nodeTypeName(node),
        state: 'completed',
        reason: completionReason(groupCompletion, node.loop_group, current),
        output: lastOutput.output,
        ...(iteration ? { iteration } : {}),
        ...withResolution(node, ctx),
      });
      return;
    }
    lastCheck = groupCompletion.check;
  }
  endExhaustedGroup(node, outputs, ctx, lastOutput, iteration, bodyCursors, lastCheck);
}

/** Per source a node inside the group resumes, the lineage the group is reached with. */
function groupEntryLineages(
  node: LoopGroupNode,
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

/** A completed group's exports, published where the executor publishes them. */
function publishGroupExports(
  node: LoopGroupNode,
  bodyCursors: ReadonlyMap<string, SessionCursor>,
  outputs: ReadonlyMap<string, NodeOutput>,
  scope: DryRunSessionScope
): void {
  const { exports } = groupExports(node, bodyCursors, sourceId => {
    const { forkKey } = resolveResumeLineage(
      scope.nodes,
      node.id,
      sourceId,
      key => dryRunHandle(key, outputs, scope) !== undefined,
      scope.entry.get(sourceId)
    );
    return dryRunHandle(forkKey, outputs, scope);
  });
  // An export replaces whatever an earlier invocation of the group exported.
  for (const sourceId of exportableSources(node)) {
    scope.handles.delete(exportedSessionKey(node.id, sourceId));
    scope.bodyCursors?.delete(exportedSessionKey(node.id, sourceId));
  }
  for (const { key, sourceId, cursor } of exports) {
    scope.handles.set(key, cursor);
    if (!scope.nodes.some(n => n.id === sourceId)) scope.bodyCursors?.set(key, cursor);
  }
}

/** A round's result as the group's own; `producer` is the body node that gave it. */
function groupOutput(
  output: NodeOutput,
  producer: DagNode | undefined,
  ctx: DryRunContext
): NodeOutput {
  const result: NodeOutput = {
    state: 'completed',
    output: output.output,
    // Not truthiness: a structured `null` is a value. As in a run (`completeLoopGroup`), the
    // body node's declared paths stay behind.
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

/** A group that ran out of iterations unmet: it fails, or completes under `on_exhausted: complete`. */
function endExhaustedGroup(
  node: LoopGroupNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  lastOutput: NodeOutput,
  iteration: number | undefined,
  bodyCursors: ReadonlyMap<string, SessionCursor>,
  lastCheck: LoopCheck | undefined
): void {
  const unmet = unmetCompletionReason(node.loop_group, lastCheck);
  if (node.loop_group.on_exhausted === 'complete') {
    publishGroupExports(node, bodyCursors, outputs, ctx.sessionScope);
    outputs.set(node.id, lastOutput);
    ctx.trace.push({
      nodeId: node.id,
      nodeType: nodeTypeName(node),
      state: 'completed',
      reason: `reached max iterations (${String(node.loop_group.max_iterations)}) ${unmet}; completed with the last output (on_exhausted: complete)`,
      output: lastOutput.output,
      ...(iteration ? { iteration } : {}),
      ...(lastCheck ? { lastCheck } : {}),
      ...withResolution(node, ctx),
    });
    return;
  }
  recordFailed(
    node,
    outputs,
    ctx,
    `Loop group exceeded max iterations (${String(node.loop_group.max_iterations)}) ${unmet}`,
    undefined,
    iteration,
    { lastCheck }
  );
}
