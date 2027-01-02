import type { RunEnding } from './run-ending';
import type { createProviderLimitDeadlineResolver } from '../executor-shared';
import { nodeInvocationKey } from '../node-record-reader';
import type { ContainerPauseBoundary } from './pause';
import type { OperatorPauseBoundary } from './operator-pause-boundary';
import type { InteractionAdmission } from '../interaction-admission';
import { newNodeInvocation, nodeCredentialOf, startNodeExecution } from '../node-execution';
import { observeCheckout } from '../checkout-observation';
import { buildAiNodeEnvironment, hostCliEnvironment } from '../exec-environment';
import { agentArchonHomeEnv } from '@archon/paths/archon-paths';
import type { NodeExecutionResult } from '../node-record-serialization';
import type {
  FanOutFrame,
  NodeCredential,
  NodeExecutionRecord,
  NodeInvocation,
} from '../schemas/node-execution';
import type { CheckoutObservation } from '../schemas/checkout-observation';
import type { ReturnsCheckout } from '../run-result';
import type { createRunToolCallAttention } from '../tool-call-attention';
import type { WorkflowSourceRoots } from '../workflow-source';
import type { WorkflowPack } from '../schemas/pack-settings';
import type { IWorkflowPlatform, WorkflowConfig, WorkflowDeps } from '../deps';
import type {
  DagNode,
  EffortLevel,
  GraphPlan,
  NodeArtifactLoopFrame,
  NodeOutput,
  NamedSessionRecord,
  SandboxSettings,
  SessionCursor,
  WebSearchMode,
  WorkflowNodeSession,
  WorkflowRun,
} from '../schemas';
import type { InputScope } from '../output-ref';
import type { DagResumeSnapshot, PersistedNodeOutput, PriorFailedNode } from '../store';
import type { ReplayPlan } from './replay-plan';
import type { RunBudgetLedger } from '../run-budget';
import { isExportedSessionKey, type ResumeLineage } from './resume-lineage';
import type { ModelAliasPreset, ResolvedAiProfile, TierName } from '../model-validation';
import type { ExecutionContext, ProviderCapabilities, TokenUsage } from '@archon/provider-contract';
import type { LoopBodyScope } from './loop-scope';
import type { RunChildWorkflowFn } from './child-run';
import type { CheckoutHold } from './attempt-checkout';

/** Workflow-level provider options. The provider options have node-level
 *  counterparts and are resolved as `node.X ?? workflowLevelOptions.X`. Two do
 *  not: `webSearchMode`, absent from `dagNodeSchema` so a workflow-level value
 *  is the only value, and `workflowTier`, which is not an author-facing field at
 *  all — it carries the workflow's resolved tier keyword for annotation. */
export interface WorkflowLevelOptions {
  effort?: EffortLevel;
  fallbackModel?: string;
  betas?: string[];
  sandbox?: SandboxSettings;
  /** Codex-only: web-search mode, consumed as `assistantConfig.webSearchMode`.
   *  Permanently workflow-level-only — decided in #2556, and the ONLY
   *  workflow-level field with no per-node counterpart. */
  webSearchMode?: WebSearchMode;
  /** Workflow-level tier keyword (when `workflow.model` is small/medium/large), so
   *  nodes that inherit the workflow model can still surface the `← tier` annotation. */
  workflowTier?: TierName;
}

/** The session the next sequential node may continue, and the node of this walk that left it. */
export interface SequentialSession {
  cursor: SessionCursor;
  /** Undefined when the session comes from the loop's round before. */
  producer: DagNode | undefined;
}

/**
 * How an attempt starts from the session it resumes. A named resume forks its starting point
 * (`source-fork`), or continues it in place on the one attempt that took it
 * (`source-continuation`, see {@link takeLatestTurn}).
 */
export type SessionResumeIntent =
  'ordinary' | 'source-fork' | 'source-continuation' | 'owner-continuation';

/** Makes a provider session durable before its node becomes authoritatively complete. */
export type SessionCheckpoint = (
  session: Pick<SessionCursor, 'sessionId' | 'turnId'>
) => Promise<void>;

/** Per-node result surfaced by a runLayers layer closure. `sessionProvider` tags which
 *  resolved provider created `output.sessionId` (session-producing paths only). */
export interface LayerNodeResult {
  nodeId: string;
  output: NodeExecutionResult;
  sessionProvider?: string;
  /** The model the node resolved to, when it resolved one; recorded with its session. */
  sessionModel?: string;
  /** For a named resume: what its session records on its cursor (`namedStart`). */
  sessionRecord?: NamedSessionRecord;
}

/**
 * A run's cross-run session scope. Concurrent runs of one workflow share a scope, so
 * `sessionsAtStart` is read once when the run starts and every persisted node continues
 * from that copy, never from a row a sibling run wrote afterwards. The read is issued
 * before any node runs; a persisted node awaits it, so a failed read surfaces at the
 * node that needed it.
 */
export interface PersistScope {
  key: string;
  /**
   * The run's workflow, captured when the scope opens. A loop body context names
   * its loop in `workflowName`, so rows are read and written under this name instead.
   */
  workflowName: string;
  sessionsAtStart: Promise<readonly WorkflowNodeSession[]>;
}

export type ClaimedWorkPausePolicy = 'finish_through_parent_pause';

/** Run-level values the caller supplies verbatim to the DAG boundary. */
export interface RunInputs {
  deps: WorkflowDeps;
  platform: IWorkflowPlatform;
  conversationId: string;
  /** The workspace nodes ACT on: provider turns, subprocesses, git, output files. */
  cwd: string;
  /**
   * Injected closure that starts a child sub-run for a `workflow:` node (#2121
   * Phase 2). Undefined when the caller (e.g. a unit test) doesn't wire it — a
   * `workflow:` node then fails fast rather than silently no-op'ing. Forwarded
   * into loop body contexts too, though a `workflow:` node inside a
   * loop body is rejected at load time.
   */
  runChildWorkflow?: RunChildWorkflowFn;
  workflowRun: WorkflowRun;
  config: WorkflowConfig;
  workflowProvider: string | undefined;
  workflowModel: string | undefined;
  aiProfile?: ResolvedAiProfile;
  workflowPreset?: ModelAliasPreset;
  artifactsDir: string;
  /**
   * The run holds its registered worktree alone, so a `mutates_checkout: false` node
   * whose only change is new untracked files has them moved out instead of failing
   * (#6750). Computed once per run pass by `executeWorkflow` and read by the top-level
   * walk only: a loop body or composed fan-out instance can run beside other nodes
   * that write the same checkout, so neither context carries it.
   */
  guardedScratchCleanup?: boolean;
  /**
   * Whether a retried agent attempt may have its checkout put back; absent means
   * `not_made_for_run`. Computed once per run pass by `executeWorkflow` and narrowed to `shared`
   * for a fan-out instance.
   */
  checkoutHold?: CheckoutHold;
  /**
   * Whether another node of this one's phase, or of a phase around it, ran or may still run.
   * Asked when the answer is needed: it turns false once every other one was skipped.
   */
  besideOthers?: () => boolean;
  /**
   * `$STATE_DIR` — the per-PROJECT cross-run state directory (#2200), shared by
   * every workflow in the project and pre-created by the executor. A run-level
   * invariant like `artifactsDir`; forwarded unchanged into loop bodies.
   */
  stateDir: string;
  logDir: string;
  baseBranch: string;
  docsDir: string;
}

/** Run-level values derived exactly once at the DAG boundary, never supplied by callers. */
export interface RunDerived {
  providerLimitDeadline: ReturnType<typeof createProviderLimitDeadlineResolver>;
  containerPause?: ContainerPauseBoundary;
  toolAttention: ReturnType<typeof createRunToolCallAttention>;
  /** Where a node that ends the whole run says so; the walk records it once it has settled. */
  ending: RunEnding;
  /**
   * The roots nodes READ executable source from — command files and named scripts.
   *
   * REQUIRED and concrete: normalized once at the DAG boundary so no leaf lookup can be
   * reached without them. They were optional at first, and an omitted argument at any one
   * of six call sites silently recreated the original source/target bug — the resolver
   * would fall back to `cwd` and look for the workflow's own files inside the workspace it
   * was executing against. Public discovery helpers keep their live-source defaults; this
   * internal path does not.
   */
  workflowSourceRoots: WorkflowSourceRoots;
  /** The run's `$INPUTS`: its values and what its workflow declares. */
  inputs: InputScope;
  /** Where nodes in these layers execute (host, or the container in Phase B). Threaded
   *  into every AI turn's SendQueryOptions and every deterministic subprocess. */
  execContext: ExecutionContext;
  /** Workflow name — used for persist_session keying + telemetry. */
  workflowName: string;
  /** False when the run's workflow declares `mutates_checkout: false`. */
  mutatesCheckout: boolean;
  /**
   * The pack the run's workflow was loaded from, undefined outside a pack. A node
   * authored in that file reads it as `$PACK_DIR`; an included node reads its own
   * block's pack from its composition record instead.
   */
  workflowPack: Pick<WorkflowPack, 'source' | 'key'> | undefined;
  workflowLevelOptions: WorkflowLevelOptions;
  /** Cross-run session persistence for this run, or undefined to skip. */
  persistScope: PersistScope | undefined;
  /**
   * The run's item scope (`item:<item_id>`) that `context: same` nodes continue from and
   * write to, or undefined when the run has no item or no node could use it. Forwarded
   * unchanged into loop bodies and composed fan-out instances.
   */
  itemScope: PersistScope | undefined;
  /** Workflow-level default for per-node `persist_session` (opt-in). */
  workflowPersistSessions: boolean;
  /**
   * Stable cross-invocation artifact scope dir (`scopes/<workflow>/<scope>/`), or
   * undefined when the run cannot use session persistence (`runMayPersistSessions`,
   * which also counts composed fan-out bodies). When set,
   * persistence-participating nodes with `output_type` mirror their typed sidecars
   * here, and a cold session resume points the user at the prior invocation's
   * artifacts by reference (#1846). Always undefined for loop bodies
   * (which also run with `persistScope: undefined`).
   */
  scopeArtifactsDir: string | undefined;
  /**
   * The top-level `returns:` node, and the checkout sampled when it completed in this pass:
   * what its result was given at (#5769). Undefined when the workflow declares no
   * `returns:`. Shared by reference, so nested contexts inherit it; only the top-level
   * DAG (empty `stepNamePrefix`) samples into it.
   */
  returnsCheckout?: ReturnsCheckout;
}

/**
 * Shared context for {@link runLayers}. Bundles the run-level invariants (deps, platform,
 * run record, resolved provider/model/options, paths, config) together with the per-subgraph
 * mutable state (the node set + its pre-computed topological layers, the shared output map,
 * session threading, usage accumulators, and resume cache).
 *
 * The top-level DAG and each loop body iteration construct their own context: the
 * top-level call uses `workflow.nodes` / a fresh `nodeOutputs`; a loop body uses the
 * loop's `nodes` / a per-iteration scoped `nodeOutputs` (reset each iteration) and a
 * `stepNamePrefix` of `'{groupId}.'` that namespaces the persisted `step_name` of EVERY
 * body event — runLayers' own control events (skip/trigger_rule/when) AND the lifecycle
 * events its node executors emit. Body lifecycle rows additionally carry `iteration`
 * in `data`. The in-process emitter payloads stay raw (unprefixed) — see #2090.
 */
export interface RunLayersContext extends RunInputs, RunDerived {
  /** One node dispatch, shared by its inner retry attempts. Never mutate the parent context. */
  nodeInvocation?: NodeInvocation;
  /** Last captured attempt for this isolated dispatch; unexpected failures retain its attribution. */
  currentExecution?: NodeExecutionRecord;
  /**
   * Ids of the nodes in this concurrent layer that have taken their
   * `mutates_checkout: false` snapshot in this run, shared by the layer's nodes. A
   * violation names the others as nodes that also ran in the layer; add-only, so a
   * named node may have finished before the write. A node that was skipped or
   * reused from a prior run never snapshots and is never named. Undefined when the
   * layer runs sequentially. Set per layer; never inherited.
   */
  guardedLayerSnapshots?: Set<string>;
  unfinishedInvocations?: DagResumeSnapshot['unfinishedInvocations'];
  /** Each workflow path dispatches once per segment; prior events are the fixed accounting baseline. */
  reportedChildUsage?: DagResumeSnapshot['reportedChildUsage'];
  unattributedChildUsagePaths?: DagResumeSnapshot['unattributedChildUsagePaths'];
  /**
   * Where the run stops for an operator's pause request; set for the top-level walk only. A
   * loop body and a composed fan-out instance leave it unset, so a round or an item
   * that has started is never cut: neither can resume in its middle.
   */
  operatorPause?: OperatorPauseBoundary;
  /** The run budget's live ledger; set only when the workflow declares `budget:`. */
  runBudget?: RunBudgetLedger;
  // --- per-subgraph mutable state (varies between top-level DAG and loop body) ---
  /** Pre-computed topological layers (caller builds once — body shape is static). runLayers walks ONLY these; there is deliberately no flat node list here. */
  layers: GraphPlan['layers'];
  /** A settled enclosing body failure prevents later interactions, including nested ones. */
  interactionAdmission?: InteractionAdmission;
  /** Shared node-output map (caller owns; runLayers writes node results here). */
  nodeOutputs: Map<string, NodeOutput>;
  /** Prior body outputs available to a loop iteration's `when:` conditions. */
  loopPrevOutputs?: ReadonlyMap<string, NodeOutput>;
  /**
   * Finish an already-claimed deterministic subgraph when a sibling pauses the parent.
   * Composed fan-out bodies set this after their durable start claim: load-time
   * validation proves they cannot create the pause themselves, and finishing the outer
   * node's claimed work avoids leaving an unresolved durable start. Cancellation and
   * deletion still stop between layers, and unclaimed instances still cannot start.
   */
  claimedWorkPausePolicy?: ClaimedWorkPausePolicy;
  /**
   * What this pass does with each node of `layers`: reuse, replay a failure, run, or decide
   * live. Run-start preflight checks the same plan, so a node it did not check never dispatches.
   */
  replayPlan: ReplayPlan;
  /** Resume cache: node ids that completed in a prior run (top-level only; undefined for body). */
  priorCompletedNodes?: Map<string, PersistedNodeOutput>;
  /**
   * Failures a run continued after a pause had already moved past (top-level only):
   * those nodes replay their failure instead of running again. Undefined on a retry.
   */
  replayedFailures?: ReadonlyMap<string, PriorFailedNode>;
  nodeSessionHandles?: Map<string, SessionCursor>;
  /** Nodes whose completed session a later named resume may fork; see `collectForkableSessionNodes`. */
  forkableSessionNodeIds?: ReadonlySet<string>;
  /**
   * Inside a loop body: per source outside the body, the lineage the loop was
   * reached with, which a body owner's first turn continues. Undefined at top level.
   */
  resumeEntryLineages?: ReadonlyMap<string, ResumeLineage>;
  bodySessionCursors?: Map<string, SessionCursor>;
  bodySessionCursorAncestry?: Map<string, Map<string, SessionCursor>>;
  /** Sequential-session threading (mutated by runLayers). Its cursor is provider-tagged so the
   *  session is only threaded into nodes that resolve to the SAME provider (#1992). */
  lastSequentialSession: SequentialSession | undefined;
  /**
   * Session id to the turn this pass saw the session end on, for sessions no attempt has
   * continued in place since. Set for the top-level walk only, so a loop body and a
   * composed fan-out instance always fork, and never filled from a checkpoint, so a resumed
   * run forks at the recorded turn. Read through {@link takeLatestTurn}.
   */
  latestTurns?: Map<string, string>;
  getReportedBoundaryErrors: () => Promise<Set<string>>;
  /**
   * Provider/model conflicts already reported to the user this run, keyed
   * `declared|resolved|modelRef`. A conflict the author wrote once at workflow level is
   * collapsed onto every node (#1764), so without this one mistake produces one message
   * per node. Genuinely distinct per-node conflicts still each get their own. Shared by
   * reference with loop body contexts so an iteration cannot re-report.
   */
  warnedProviderConflicts: Set<string>;
  /** Run-level usage accumulators (mutated by runLayers; caller reads after). */
  totalCostUsd: number | undefined;
  totalCostPartial?: boolean;
  totalTokens: TokenUsage | undefined;
  totalTokensUnknown?: boolean;
  /** Prefix prepended to every persisted `step_name` ('' for top-level, '{groupId}.' for a loop body). */
  stepNamePrefix: string;
  /** Complete runtime loop lineage for typed body artifacts; empty at top level. */
  loopPath: NodeArtifactLoopFrame[];
  /** The composed fan-out instances this walk runs in, outermost first; empty outside one. */
  fanOutPath: readonly FanOutFrame[];
  /**
   * One {@link LoopBodyScope} per enclosing loop iteration, outermost first; empty
   * outside a loop body. Every body node template resolves its `$LOOP_PREV.*`
   * references against these, in the same pass as its other references.
   */
  loopBodyScopes: readonly LoopBodyScope[];
}

/**
 * Capture immutable attribution before one execution attempt starts.
 *
 * `checkoutStart` is this attempt's checkout sample. The first sample also becomes the
 * invocation's, and the dispatch context keeps that invocation, so a retry or a resumed
 * continuation is compared with where the invocation began rather than where it paused.
 */
export function beginExecution(
  ctx: RunLayersContext,
  node: DagNode,
  options: {
    provider?: string;
    model?: string;
    tier?: TierName;
    effort?: EffortLevel;
    sessionId?: string;
    capabilities?: ProviderCapabilities;
    checkoutStart?: CheckoutObservation;
  } = {}
): NodeExecutionRecord {
  let invocation = ctx.nodeInvocation ?? newWalkInvocation(ctx);
  if (options.checkoutStart !== undefined && invocation.checkoutStart === undefined) {
    invocation = { ...invocation, checkoutStart: options.checkoutStart };
  }
  ctx.nodeInvocation = invocation;
  const credential =
    options.provider === undefined
      ? undefined
      : spentCredential(ctx, options.provider, options.model);
  const execution = startNodeExecution({
    runId: ctx.workflowRun.id,
    path: ctx.stepNamePrefix + node.id,
    node,
    invocation,
    ...options,
    ...(credential !== undefined ? { credential } : {}),
  });
  ctx.currentExecution = execution;
  return execution;
}

/**
 * The credential `provider` spends for the vendor `model` names, as this execution's preflight
 * chose it (`WorkflowConfig.credentialSources`). None when the provider names no vendor.
 */
function spentCredential(
  ctx: Pick<RunLayersContext, 'deps' | 'config'>,
  provider: string,
  model: string | undefined
): NodeCredential | undefined {
  const vendor = ctx.deps.providers.get(provider)?.credentials.vendorFor(model);
  if (vendor === undefined) return undefined;
  const source = ctx.config.credentialSources?.find(
    entry => entry.provider === provider && entry.vendor === vendor
  );
  return source && nodeCredentialOf(source);
}

/** A new invocation of a node in this walk, naming the loop frames and instances it runs in. */
function newWalkInvocation(ctx: Pick<RunLayersContext, 'loopPath' | 'fanOutPath'>): NodeInvocation {
  return { ...newNodeInvocation(ctx.loopPath), fanOutPath: [...ctx.fanOutPath] };
}

/** The invocation a node of this walk runs under: one a prior pass left unfinished, or new. */
export function walkInvocation(ctx: RunLayersContext, nodeId: string): NodeInvocation {
  const key = nodeInvocationKey(ctx.stepNamePrefix + nodeId, ctx.loopPath);
  return ctx.unfinishedInvocations?.get(key)?.invocation ?? newWalkInvocation(ctx);
}

/**
 * Sample the checkout a node is about to execute against, through the run's execution
 * backend. Taken at every attempt start of a node that runs code or an agent there.
 */
export function observeNodeCheckout(ctx: RunLayersContext): Promise<CheckoutObservation> {
  return observeCheckout(ctx.cwd, ctx.execContext, {
    runId: ctx.workflowRun.id,
    artifactsDir: ctx.artifactsDir,
  });
}

export function aiNodeEnvironment(
  ctx: RunLayersContext,
  execution: NodeExecutionRecord
): Record<string, string> {
  return buildAiNodeEnvironment(
    execution,
    ctx.artifactsDir,
    hostCliEnvironment(ctx.execContext, ctx.config.envVars ?? {}),
    // The engine's own home: project env cannot move the install a node acts on.
    agentArchonHomeEnv()
  );
}

/**
 * The checkpoint through which a node whose session a named resume may fork records its
 * provider session as soon as the provider reports it. Undefined for every other node.
 */
export function sessionCheckpoint(
  ctx: RunLayersContext,
  node: DagNode,
  provider: string
): SessionCheckpoint | undefined {
  if (ctx.nodeSessionHandles === undefined || ctx.forkableSessionNodeIds?.has(node.id) !== true) {
    return undefined;
  }
  return async ({ sessionId, turnId }): Promise<void> => {
    await ctx.deps.store.upsertWorkflowRunNodeSession({
      workflow_run_id: ctx.workflowRun.id,
      node_id: ctx.stepNamePrefix + node.id,
      provider,
      provider_session_id: sessionId,
      ...(turnId !== undefined ? { provider_turn_id: turnId } : {}),
    });
  };
}

/**
 * Claims a session for one attempt to continue in place: true only while the session is
 * known to still end at `turnId`, and then for one caller. Whatever that attempt does, a
 * retry or a later node finds no entry and forks at the turn; only its completion records
 * the session's new last turn.
 */
export function takeLatestTurn(
  ctx: RunLayersContext,
  { sessionId, turnId }: Pick<SessionCursor, 'sessionId' | 'turnId'>
): boolean {
  if (turnId === undefined || ctx.latestTurns?.get(sessionId) !== turnId) return false;
  return ctx.latestTurns.delete(sessionId);
}

/**
 * The session a named resume in this scope may fork under `key`: a completed node's, or a
 * loop's export. Inside a body an export lives with the owner cursors, which every pause
 * persists; an owner's own cursor is never found this way, so a body walk sees only the
 * turns of the current iteration.
 */
export function forkableHandle(ctx: RunLayersContext, key: string): SessionCursor | undefined {
  return (
    ctx.nodeSessionHandles?.get(key) ??
    (isExportedSessionKey(key) ? ctx.bodySessionCursors?.get(key) : undefined)
  );
}
