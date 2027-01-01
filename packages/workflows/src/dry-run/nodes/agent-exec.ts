import { readComposedBindings } from '../../compiled-command';
import { resolveNodeBindings } from '../../dag/references';
import { substituteLoopBodyText } from '../../dag/loop-scope';
import { withBoundInputs } from '../../output-ref';
import {
  isAgentNode,
  isExecNode,
  isNodeContextResume,
  type AgentNode,
  type ExecNode,
  type NodeOutput,
  type SessionCursor,
} from '../../schemas';
import {
  TOLERATED_STUB_REASON,
  bindingShellContext,
  executesCode,
  hasAuthoredStub,
  loadDryRunCommand,
  recordFailed,
  resolveText,
  stubFor,
  withResolution,
  dryRunHandle,
  type DryRunContext,
} from '../context';
import { nodeTypeName } from '../../node-type-name';
import type { DryRunTraceEntry } from '../schemas';
import { namedStart, ownsBodySessionCursor } from '../../dag/resume-lineage';
import { completedOutput, generatedStubFor, type DryRunStubValue } from '../stubs';
import type { SimulatedExecution } from '../execution';
import { executeStep, resolveStep, scriptRuntimeMismatch } from './exec';

/** An agent or exec node: resolve its text, then hydrate a stub or, with `--exec-code`, run the code. */
export async function simulateAgentOrExec(
  node: AgentNode | ExecNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration: number | undefined,
  execution: SimulatedExecution
): Promise<void> {
  if (isExecNode(node) && executesCode(node, ctx)) {
    await executeStep(node, outputs, ctx, iteration, execution);
    return;
  }
  const resolvedText = isExecNode(node)
    ? (await resolveStep(node, outputs, ctx)).text
    : await resolveAgentText(node, outputs, ctx);
  const named = isAgentNode(node) ? startNamedResume(node, outputs, ctx) : undefined;
  if (named !== undefined && 'error' in named) {
    recordFailed(node, outputs, ctx, named.error, resolvedText, iteration);
    return;
  }
  const mismatch = isExecNode(node)
    ? await scriptRuntimeMismatch(node, resolvedText, ctx)
    : undefined;
  if (mismatch !== undefined) {
    recordFailed(node, outputs, ctx, mismatch, resolvedText, iteration);
    return;
  }
  const stub = stubFor(node, ctx, iteration);
  hydrateStub(node, stub, resolvedText, outputs, ctx, iteration, named?.trace ?? {});
  if (named?.cursor !== undefined && outputs.get(node.id)?.state === 'completed') {
    recordNamedSession(node, named.cursor, ctx);
  }
}

async function resolveAgentText(
  node: AgentNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext
): Promise<string> {
  const sourceText =
    node.source.kind === 'command'
      ? await loadDryRunCommand(
          ctx,
          node,
          substituteLoopBodyText(node.source.name, ctx.loopBodyScopes)
        )
      : node.source.prompt;
  // Command bindings merge over run inputs into the `$INPUTS` bag. A composed command node
  // carries its map in the engine-private payload, having been materialized into an inline
  // prompt at expansion (#2964).
  const nodeWith = node.source.kind === 'command' ? node.source.with : readComposedBindings(node);
  const nodeBindings =
    nodeWith !== undefined
      ? resolveNodeBindings(node.id, nodeWith, bindingShellContext(ctx, outputs))
      : undefined;
  const inputs = withBoundInputs(ctx.inputs, nodeBindings);
  return resolveText(sourceText, ctx, outputs, 'prompt', '', inputs);
}

function hydrateStub(
  node: AgentNode | ExecNode,
  stub: DryRunStubValue | undefined,
  resolvedText: string,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration: number | undefined,
  sessionTrace: Pick<DryRunTraceEntry, 'session'>
): void {
  // `trigger_rule: all_done` declares this node a barrier/join that runs regardless
  // of upstream outcome — a real run reaches it independent of dry-run fixture data,
  // so a missing stub here is an authoring gap, not evidence the simulated run would
  // fail (#2869). Tolerate it the way `--default-stubs` tolerates any missing stub —
  // a generated placeholder — while still reporting the gap via `missingStubs` (and,
  // since the gap never blocks this node, `toleratedMissingStubs`) so the fixture
  // stays honest about what it never verified.
  const tolerated = stub === undefined && node.trigger_rule === 'all_done';
  if (stub !== undefined || tolerated) {
    if (tolerated) ctx.missingStubs.add(node.id);
    // The tolerance claim waits for the placeholder to exist. `generatedStubFor`
    // throws on an `output_format` it cannot satisfy, and `simulateNode`'s catch
    // then fails the node — so a node added to `toleratedMissingStubs`
    // any earlier would report a gap that never blocked it while that gap is
    // exactly what blocked it, and `checkFixture` would filter the blocker away.
    const hydrated = completedOutput(node, stub === undefined ? generatedStubFor(node) : stub);
    if (!hasAuthoredStub(node, ctx)) ctx.generatedOutputs.add(hydrated);
    if (tolerated) ctx.toleratedMissingStubs.add(node.id);
    outputs.set(node.id, hydrated);
    ctx.trace.push({
      nodeId: node.id,
      nodeType: nodeTypeName(node),
      state: 'stubbed',
      ...(tolerated ? { reason: TOLERATED_STUB_REASON } : {}),
      resolvedText,
      output: hydrated.output,
      ...(iteration ? { iteration } : {}),
      ...withResolution(node, ctx),
      ...sessionTrace,
    });
    return;
  }
  ctx.missingStubs.add(node.id);
  recordFailed(
    node,
    outputs,
    ctx,
    `Missing reachable stub for node '${node.id}'`,
    resolvedText,
    iteration
  );
}

/**
 * Where a named resume starts, chosen as the executor chooses it (`namedStart`): the trace
 * of the session it continues and the simulated cursor it will end in, or the executor's
 * refusal when the point it must fork left no session.
 */
function startNamedResume(
  node: AgentNode,
  outputs: ReadonlyMap<string, NodeOutput>,
  ctx: DryRunContext
):
  | { trace: Pick<DryRunTraceEntry, 'session'>; cursor: SessionCursor }
  | { error: string }
  | undefined {
  if (!isNodeContextResume(node.context)) return undefined;
  const source = node.context.resume;
  const scope = ctx.sessionScope;
  const { fork, record } = namedStart(
    scope.nodes,
    node.id,
    source,
    key => dryRunHandle(key, outputs, scope),
    scope.entry.get(source),
    scope.bodyCursors?.get(node.id)
  );
  if (record === undefined) {
    const through = fork.forkKey === source ? '' : ` through '${fork.forkKey}'`;
    return {
      error: `Node '${node.id}' cannot resume '${source}'${through}: the completed source has no available provider session.`,
    };
  }
  const sessionId = [
    ...ctx.loopGroupPath.map(frame => `${frame.groupId}#${String(frame.iteration)}`),
    node.id,
  ].join('/');
  return {
    trace: {
      session: {
        source,
        continues: fork.forkKey,
        ...(fork.dropped.length > 0 ? { dropped: [...fork.dropped] } : {}),
      },
    },
    cursor: { sessionId, provider: 'dry-run', ...record },
  };
}

/** A stubbed named resume left its simulated session, as a completed one does live. */
function recordNamedSession(
  node: AgentNode | ExecNode,
  cursor: SessionCursor,
  ctx: DryRunContext
): void {
  const scope = ctx.sessionScope;
  scope.handles.set(node.id, cursor);
  if (ownsBodySessionCursor(node, new Set(scope.nodes.map(n => n.id)))) {
    scope.bodyCursors?.set(node.id, cursor);
  }
}
