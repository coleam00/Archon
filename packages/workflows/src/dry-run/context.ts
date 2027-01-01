/** The state one dry-run simulation threads through every node, and the helpers each node kind shares. */
import type { WorkflowConfig } from '../deps';
import type { InteractionAdmission } from '../interaction-admission';
import { join } from 'node:path';
import {
  nodeTemplateReferences,
  type ShellInputContext,
  type RequiredOutputRefContext,
} from '../dag/references';
import type { InvocationListings } from '../invocation-listings';
import { skipReasonForCause } from '../dag/trigger-rule';
import { nodeInvocationKey } from '../node-record-reader';
import type { NodeOutcome } from '../schemas/node-outcomes';
import { type LoopBodyScope } from '../dag/loop-scope';
import { resolveIncludeOutputAliases } from '../compiled-command';
import type { InputScope, JsonValue } from '../output-ref';
import type { NodeArtifactLoopFrame } from '../schemas/node-artifact';
import type { RecordedTypedOutput } from '../typed-output-bindings';
import { loadCommandPrompt } from '../load-command-prompt';
import { substituteWorkflowVariables, type TextSurface } from '../workflow-variables';
import { resolveNodeModelScope, type WorkflowModelScope } from '../node-model-resolution';
import type { ResolvedAiProfile } from '../model-validation';
import { assertWorkflowSourceIntegrity, type WorkflowSourceRoots } from '../workflow-source';
import {
  isAgentNode,
  isExecNode,
  isLoopNode,
  type DagNode,
  type SessionCursor,
  type NodeOutput,
  type SkipCause,
  type ResolvedWorkflow,
} from '../schemas';
import type { DryRunResolution, DryRunTraceEntry } from './schemas';
import type { DryRunStore } from './store';
import { nodeTypeName } from '../node-type-name';
import { maskFailureText } from '../failure-text';
import { isExportedSessionKey, type ResumeLineage } from '../dag/resume-lineage';
import {
  assertAuthoredStubSatisfiesSchema,
  generatedStubFor,
  type DryRunStubs,
  type DryRunIterationStubs,
  type DryRunStubValue,
} from './stubs';

/** The simulated run's id: what its processes are told and its scratch store knows it by. */
export const DRY_RUN_ID = 'dry-run';

/** What a step's invocation came to, or `undefined` while it only holds its place. */
export interface RecordedOutcome {
  key: string;
  outcome: NodeOutcome | undefined;
}

/**
 * Outcomes in listing order. Each node of a layer records into a nested list of its own, so the
 * order in which the layer's nodes run and end cannot change the listing.
 */
export type OutcomeList = (RecordedOutcome | OutcomeList)[];

export interface DryRunContext
  extends Pick<WorkflowConfig, 'envVars' | 'protectedEnvKeys' | 'protectedCredentialValues'> {
  workflow: ResolvedWorkflow;
  userMessage: string;
  cwd: string;
  /**
   * The working directory trusted bash/script code EXECUTES in (exec-code nodes only).
   * Defaults to `cwd`; `workflow test` points it at a scratch worktree of HEAD (#2851)
   * so executed nodes see a clean checkout and cannot write into the caller's tree.
   */
  execWorkspace: string;
  /**
   * Where a named script's file and a `command:` node's text are READ from — the same
   * source/target split a real run makes. Defaults to reading `cwd` live, which is the
   * direct `--dry-run` path; `workflow test` supplies its capture's roots so a fixture
   * executes the bytes a real run would freeze (#2851).
   */
  sourceRoots: WorkflowSourceRoots;
  stubs: DryRunStubs;
  iterationStubs: DryRunIterationStubs;
  /** Nodes whose execution record some binding reads (`$<node>.execution.checkoutStart`). */
  checkoutProducers: ReadonlySet<string>;
  /**
   * The run's EFFECTIVE `$INPUTS` and what its workflow declares. The values are pack
   * defaults, then declared defaults, then the project's pack settings file, then
   * caller-supplied values: the same merge a real run performs at start
   * (`resolveRunStartInputs` in pack-settings.ts). They are logical JSON values (#2637 — a
   * typed declared default stays typed).
   */
  inputs: InputScope;
  /**
   * The enclosing loop_group's previous-iteration outputs, the snapshot a body `when:`
   * resolves `$LOOP_PREV.*` against. Empty on the first iteration; undefined outside a
   * loop_group body, where the condition parser rejects `$LOOP_PREV`.
   */
  loopPrevOutputs?: ReadonlyMap<string, NodeOutput>;
  /**
   * One scope per enclosing loop_group iteration, outermost first; every body text
   * resolves against them, as in a real run (`RunLayersContext.loopBodyScopes`).
   */
  loopBodyScopes: readonly LoopBodyScope[];
  /** The enclosing loop_group iterations, outermost first, as a real run records them. */
  loopGroupPath: readonly NodeArtifactLoopFrame[];
  /**
   * Every typed output the simulation has produced, in order, for typed bindings.
   * With execution enabled, authored and executed outputs are also published once.
   */
  typedOutputs: { recorded: RecordedTypedOutput; output: NodeOutput }[];
  /** One object for the whole simulation, so the context copies of parallel peers share it. */
  nodeOutcomes: { recorded: OutcomeList; firstFailedNode: string | null };
  /** Where this context records: `nodeOutcomes.recorded`, or the list of the node being simulated. */
  outcomeList: OutcomeList;
  /**
   * Paths of the reached nodes that `nodeOutcomes` leaves out because their output is a
   * generated placeholder. A Set, so the context copies of parallel peers share it.
   */
  unlistedNodes: Set<string>;
  /** Placeholders remain visible in previews but cannot decide executed completion. */
  generatedOutputs: WeakSet<NodeOutput>;
  /** A probe tree could not be stopped; its writable scratch must remain available. */
  survivingProbeTree?: true;
  /**
   * Per-simulation `$ARTIFACTS_DIR` / `$STATE_DIR` / `$LOG_DIR`, under a uniquely named root in
   * `<archonHome>/temp/` — NEVER inside the simulated repository, which holds source
   * only (#2619). Created for enabled code execution or authored typed-output publication,
   * and removed when the simulation ends. Disabled execution creates nothing.
   */
  artifactsDir: string;
  /** The simulated run's output root, which `artifactsDir` lies under. */
  outputRoot: string;
  stateDir: string;
  logDir: string;
  /** What executed code reads and writes instead of the install's store, beside those directories. */
  store: DryRunStore;
  execCode: boolean;
  defaultStubs: boolean;
  trace: DryRunTraceEntry[];
  /** What executed code returned, per node; see `DryRunSimulation.computed`. */
  computed: Map<string, JsonValue>;
  consumedStubs: Set<string>;
  missingStubs: Set<string>;
  /** Always a subset of `missingStubs` — see {@link dryRunResultSchema}'s field doc. */
  toleratedMissingStubs: Set<string>;
  halted?: 'paused' | 'cancelled';
  interactionAdmission?: InteractionAdmission;
  /** Shared across concurrent peers in one layer so checkout-guard failures name siblings. */
  guardedLayerSnapshots?: Set<string>;
  /** Workflow-level provider/model fallbacks, for the per-node resolution report. */
  scope: WorkflowModelScope;
  assistantModels: Readonly<Record<string, string | undefined>>;
  aiProfile?: ResolvedAiProfile;
  /** What a named resume in the graph being simulated continues; swapped for each loop body. */
  sessionScope: DryRunSessionScope;
}

/**
 * The sessions a named resume may continue within one graph, as the executor holds them in
 * `nodeSessionHandles`, `resumeEntryLineages` and `bodySessionCursors` (#6470).
 */
export interface DryRunSessionScope {
  /** The graph's nodes: the workflow's, or a loop_group body's. */
  nodes: readonly DagNode[];
  /** Per outside source, the lineage the enclosing group was reached with. */
  entry: ReadonlyMap<string, ResumeLineage>;
  /** Simulated sessions of the resumers this scope completed, and the exports it can see. */
  handles: Map<string, SessionCursor>;
  /** Inside a body: owner cursors and nested exports, kept across the group's iterations. */
  bodyCursors: Map<string, SessionCursor> | undefined;
}

/**
 * The simulated session a named resume may fork under `key`, read as the executor reads
 * `forkableHandle`. A completed node that resumed nothing stands for itself by its key.
 */
export function dryRunHandle(
  key: string,
  outputs: ReadonlyMap<string, NodeOutput>,
  scope: DryRunSessionScope
): SessionCursor | undefined {
  return (
    scope.handles.get(key) ??
    (isExportedSessionKey(key) ? scope.bodyCursors?.get(key) : undefined) ??
    (outputs.get(key)?.state === 'completed' ? { sessionId: key, provider: 'dry-run' } : undefined)
  );
}

export async function loadDryRunCommand(
  ctx: DryRunContext,
  node: DagNode,
  command: string
): Promise<string> {
  await assertWorkflowSourceIntegrity(ctx.sourceRoots);
  const result = await loadCommandPrompt(ctx.sourceRoots, command);
  if (!result.success) throw new Error(result.message);
  return resolveIncludeOutputAliases(node, result.content);
}

/** `$DOCS_DIR`: in the workspace for code the dry run executes, else in the project. */
export function dryRunDocsDir(ctx: DryRunContext, surface: TextSurface): string {
  return join(ctx.execCode && surface !== 'prompt' ? ctx.execWorkspace : ctx.cwd, 'docs');
}

export function resolveText(
  text: string,
  ctx: DryRunContext,
  outputs: Map<string, NodeOutput>,
  surface: TextSurface = 'prompt',
  loopPrevOutput = '',
  // The `$INPUTS` bag for this text — run-level inputs unless the node carries
  // node-local `with:` bindings, which merge OVER them (#2637; nearest wins,
  // matching the executor's command-prompt path).
  inputs: InputScope = ctx.inputs,
  /** Set for code the dry run executes; a preview has no listings. */
  executed?: {
    listings: InvocationListings;
    requiredContext?: RequiredOutputRefContext;
    loopBodyScopes?: readonly LoopBodyScope[];
  }
): string {
  return substituteWorkflowVariables(
    text,
    DRY_RUN_ID,
    ctx.userMessage,
    ctx.artifactsDir,
    'dry-run-base',
    dryRunDocsDir(ctx, surface),
    loopPrevOutput,
    {
      stateDir: ctx.stateDir,
      typedArtifactsFile: executed?.listings.typedArtifactsFile ?? '',
      nodeOutcomesFile: executed?.listings.nodeOutcomesFile ?? '',
      inputs,
      references: nodeTemplateReferences(
        text,
        { nodeOutputs: outputs, loopBodyScopes: executed?.loopBodyScopes ?? ctx.loopBodyScopes },
        surface,
        executed?.requiredContext
          ? { artifactsDir: ctx.artifactsDir, requiredContext: executed.requiredContext }
          : {}
      ),
    }
  );
}

/**
 * A minimal executor `ShellInputContext` over the simulation's state, so node-local
 * `with:` bindings resolve through the executor's OWN `resolveNodeBindings` — the
 * preview and the real run share one resolver and cannot drift (#2637).
 */
export function bindingShellContext(
  ctx: DryRunContext,
  outputs: Map<string, NodeOutput>
): ShellInputContext {
  return {
    workflowRun: { id: DRY_RUN_ID, user_message: ctx.userMessage },
    inputs: ctx.inputs,
    artifactsDir: ctx.artifactsDir,
    stateDir: ctx.stateDir,
    baseBranch: 'dry-run-base',
    docsDir: dryRunDocsDir(ctx, 'shell'),
    nodeOutputs: outputs,
    loopBodyScopes: ctx.loopBodyScopes,
  };
}

/**
 * Report which provider and model an AI-turn node will run on, and where each value came
 * from. Non-AI nodes (bash / script / wait / cancel / include / workflow) make no
 * provider call, so they carry no resolution.
 *
 * Uses the executor's own resolver, never a copy of the chain: a second implementation
 * would drift, and a drifted report is worse than no report.
 */
function resolutionFor(node: DagNode, ctx: DryRunContext): DryRunResolution | undefined {
  const type = nodeTypeName(node);
  if (type !== 'command' && type !== 'prompt' && type !== 'loop' && type !== 'loop_group') {
    return undefined;
  }
  const resolved = resolveNodeModelScope(node, ctx.scope, ctx.assistantModels, ctx.aiProfile);
  return {
    provider: resolved.provider,
    ...(resolved.model !== undefined ? { model: resolved.model } : {}),
    ...(resolved.effort !== undefined ? { effort: resolved.effort } : {}),
    providerFrom: resolved.providerOrigin,
    modelFrom: resolved.modelOrigin,
    effortFrom: resolved.effortOrigin,
    ...(resolved.authoredIn !== undefined ? { authoredIn: resolved.authoredIn } : {}),
    ...(resolved.providerConflict ? { providerConflict: resolved.providerConflict } : {}),
  };
}

/** Spread helper: `{ resolution }` for an AI-turn node, `{}` otherwise. */
export function withResolution(
  node: DagNode,
  ctx: DryRunContext
): { resolution?: DryRunResolution } {
  const resolution = resolutionFor(node, ctx);
  return resolution ? { resolution } : {};
}

export function recordSkipped(
  node: DagNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  reason: string,
  cause: SkipCause,
  iteration?: number,
  diagnostic?: string
): void {
  outputs.set(node.id, { state: 'skipped', output: '', cause });
  ctx.trace.push({
    nodeId: node.id,
    nodeType: nodeTypeName(node),
    state: 'skipped',
    reason,
    cause,
    ...(diagnostic !== undefined ? { diagnostic: maskFailureText(diagnostic) } : {}),
    ...(iteration ? { iteration } : {}),
  });
}

export function recordFailed(
  node: DagNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  reason: string,
  resolvedText?: string,
  iteration?: number,
  details: Pick<
    Extract<DryRunTraceEntry, { state: 'failed' }>,
    'kind' | 'lastCheck' | 'attempts'
  > = {}
): void {
  // Masked before a later node can quote it, as a real run records it.
  const error = maskFailureText(reason);
  const failed: NodeOutput = { state: 'failed', output: '', error };
  outputs.set(node.id, failed);
  // Called once the step has ended (after any retries); capture it before asynchronous
  // scratch cleanup can reverse the order in which two peers finish.
  if (ctx.execCode) recordNodeOutcome(node, failed, ctx);
  ctx.trace.push({
    nodeId: node.id,
    nodeType: nodeTypeName(node),
    state: 'failed',
    reason: error,
    ...details,
    ...(resolvedText !== undefined ? { resolvedText } : {}),
    ...(iteration ? { iteration } : {}),
    // A node that failed for want of a stub is exactly the one an author is inspecting,
    // so it keeps its resolution report.
    ...withResolution(node, ctx),
  });
}

/**
 * The run's first operational failure: a probe that timed out, could not start or could
 * not be trusted. Every context copy, including each interactive peer's, shares one
 * trace, so this is the run-wide record the scheduler, the outcome and fixture matching
 * all read. A per-context flag would be lost on a peer's copy.
 */
export function firstOperationalFailure(
  trace: readonly DryRunTraceEntry[]
): DryRunTraceEntry | undefined {
  return trace.find(entry => entry.state === 'failed' && entry.kind === 'operational');
}

/**
 * Trace reason for a missing stub that `trigger_rule: all_done` tolerated (#2869).
 * Shared by the single-node gate and by `simulateLoop`, which resolves its own stub
 * and so never reaches that gate (#2966).
 */
export const TOLERATED_STUB_REASON =
  'Missing stub tolerated by trigger_rule: all_done — using a generated placeholder';

/** The path a real run records for a node: its enclosing loop groups, then its id. */
export function simulatedNodePath(nodeId: string, ctx: DryRunContext): string {
  return [...ctx.loopGroupPath.map(frame => frame.groupId), nodeId].join('.');
}

export function recordNodeOutcome(
  node: DagNode,
  result: NodeOutput | undefined,
  ctx: DryRunContext
): void {
  const path = simulatedNodePath(node.id, ctx);
  const frames = [...ctx.loopGroupPath];
  const key = nodeInvocationKey(path, frames);
  if (result === undefined) {
    ctx.outcomeList.push({ key, outcome: undefined });
    return;
  }
  if (result.state === 'failed') ctx.nodeOutcomes.firstFailedNode ??= path;
  const outcome: NodeOutcome = {
    node_id: path,
    state: result.state,
    ...(frames.length > 0 ? { loop_group_path: frames } : {}),
    ...(result.state === 'failed' ? { error: result.error } : {}),
    ...(result.state === 'skipped'
      ? { reason: skipReasonForCause(result.cause), cause: result.cause }
      : {}),
    ...(result.state === 'completed' &&
    recordsStructuredOutput(node) &&
    'structuredOutput' in result
      ? { output: result.structuredOutput }
      : {}),
  };
  ctx.outcomeList.push({ key, outcome });
}

export function hasAuthoredStub(node: DagNode, ctx: DryRunContext): boolean {
  return Object.hasOwn(ctx.stubs, node.id) || Object.hasOwn(ctx.iterationStubs, node.id);
}

/**
 * Whether a run records a structured value for this node whenever it has one. The engine makes
 * the value of a wait, a child run or a group; an agent, a loop, a `bash` or a `script` node
 * has one only by its `output_format`, also where an object stub gave the simulation one.
 */
export function recordsStructuredOutput(node: DagNode): boolean {
  return (
    node.output_format !== undefined || !(isAgentNode(node) || isLoopNode(node) || isExecNode(node))
  );
}

/** Whether the dry run runs this node's own code, rather than reading a stub for it. */
export function executesCode(node: DagNode, ctx: DryRunContext): boolean {
  return ctx.execCode && isExecNode(node) && !hasAuthoredStub(node, ctx);
}

/**
 * The stub written for this node and iteration, neither checked nor counted as used. Only a
 * caller with its own complete check reads it here; every other one goes through `stubFor`.
 */
export function authoredStub(
  node: DagNode,
  ctx: DryRunContext,
  iteration = 1
): DryRunStubValue | undefined {
  if (!Object.hasOwn(ctx.iterationStubs, node.id))
    return Object.hasOwn(ctx.stubs, node.id) ? ctx.stubs[node.id] : undefined;
  const sequence = ctx.iterationStubs[node.id];
  return sequence[Math.min(iteration - 1, sequence.length - 1)];
}

export function stubFor(
  node: DagNode,
  ctx: DryRunContext,
  iteration = 1
): DryRunStubValue | undefined {
  if (hasAuthoredStub(node, ctx)) {
    const authored = authoredStub(node, ctx, iteration);
    if (authored !== undefined) assertAuthoredStubSatisfiesSchema(node, authored);
    if (authored !== undefined) ctx.consumedStubs.add(node.id);
    return authored;
  }
  if (ctx.defaultStubs && !(isExecNode(node) && ctx.execCode)) {
    return generatedStubFor(node);
  }
  return undefined;
}
