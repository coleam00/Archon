import {
  type ExecutionContext,
  type ProviderRegistry,
  type PreparedStrictSchemaIssue,
  findPreparedStrictSchemaIssues,
  requireProvider,
} from '@archon/provider-contract';
import {
  type AgentNode,
  type DagNode,
  type LoopGroupNode,
  type ResolvedWorkflow,
  isLoopGroupNode,
  isNodeContextResume,
  isOutputFormatEnforced,
  loopSessionNode,
  namedResumeProblem,
  sessionCapabilityProblem,
} from '../schemas';
import type { ResolvedAiProfile } from '../model-validation';
import {
  type NodeModelResolution,
  type WorkflowModelScope,
  assistantModelDefaults,
  loopGroupBodyModelScope,
  resolveNodeModel,
  resolveNodeModelScope,
} from '../node-model-resolution';
import { type ProviderInvocation, providerInvocation } from './provider-invocation';
import { spendCeilingCapabilityProblem } from '../run-budget';
import type { SequentialSessionCursor } from './run-context';
import { dispatches, type ReplayPlan } from './replay-plan';
import {
  type ScopedCapability,
  scopedCapabilityMismatchMessage,
  unsupportedScopedCapabilities,
} from './provider-resolution';

export { providerInvocation, type ProviderInvocation };

/** One node that can reach a provider, and what resolving its provider gave. */
export interface ProviderInvokingNode {
  /** The node: an agent or a loop. */
  node: AgentNode | LoopGroupNode;
  /**
   * The `persist_sessions` default the node runs with: the workflow's at top level and
   * in a composed fan-out body, false inside a loop_group body, which the executor runs
   * without it.
   */
  persistSessionsDefault: boolean;
  /**
   * The run's own resolution of `node`; a group's body inherits its scope. Only a group
   * resolves without a provider: any other node then fails with `NoDefaultProviderError`.
   */
  resolved:
    | { ok: true; resolution: ReturnType<typeof resolveNodeModelScope> }
    | { ok: false; error: unknown };
}

/** Where a provider walk starts: the run's workflow-level scope and defaults. */
export interface ProviderWalkStart {
  scope: WorkflowModelScope;
  assistantModels: Readonly<Record<string, string | undefined>>;
  aiProfile: ResolvedAiProfile | undefined;
  /**
   * Given, a node whose provider is not installed fails to resolve, as a run refuses it. A
   * group is exempt: it calls no provider itself.
   */
  providers?: ProviderRegistry;
  /** The workflow-level `persist_sessions` default. */
  persistSessions: boolean;
}

/**
 * Walk every node that can invoke a provider, as {@link providerInvocation} classifies
 * it, resolving each with the chain the run dispatches with. A loop_group body inherits
 * the group's resolved provider, model and preset, as `executeLoopGroupNode` gives it,
 * and no `persist_sessions` default; a group that fails to resolve leaves its body on
 * the enclosing scope. A composed fan-out body runs in the fan-out's own scope, as each
 * instance does. Resolution failures are handed to `visit`, not thrown, so a caller
 * that reports every problem can keep walking.
 */
export function walkProviderInvokingNodes(
  nodes: readonly DagNode[],
  start: ProviderWalkStart,
  visit: (entry: ProviderInvokingNode) => void
): void {
  const { scope, persistSessions } = start;
  for (const node of nodes) {
    const invocation = providerInvocation(node);
    if (invocation.kind === 'none') continue;
    if (invocation.kind === 'composed') {
      walkProviderInvokingNodes(invocation.body, start, visit);
      continue;
    }
    const resolved = resolveInvoked(invocation.node, invocation.kind === 'group', start);
    visit({ node: invocation.node, resolved, persistSessionsDefault: persistSessions });
    if (invocation.kind !== 'group') continue;
    walkProviderInvokingNodes(
      invocation.node.loop_group.nodes,
      {
        ...start,
        scope: resolved.ok ? loopGroupBodyModelScope(scope, resolved.resolution) : scope,
        persistSessions: false,
      },
      visit
    );
  }
}

/** What a run resolves its nodes with: its config, AI profile and workflow-level scope. */
export interface RunNodeScope {
  config: { assistants: Record<string, Record<string, unknown> | undefined> };
  aiProfile: ResolvedAiProfile;
  scope: WorkflowModelScope;
}

/**
 * Each node of a run that calls a provider, with the provider and model it resolved to;
 * a node that does not resolve throws, as the run refuses it. Every AI node counts, also
 * one a `when:` may skip: that is only known once the run spends.
 */
export function walkRunProviderNodes(
  providers: ProviderRegistry,
  nodes: readonly DagNode[],
  run: RunNodeScope,
  visit: (node: DagNode, resolution: NodeModelResolution) => void
): void {
  const start = {
    scope: run.scope,
    assistantModels: assistantModelDefaults(run.config),
    aiProfile: run.aiProfile,
    providers,
    persistSessions: false,
  };
  walkProviderInvokingNodes(nodes, start, ({ node, resolved }) => {
    if (!resolved.ok) throw resolved.error;
    const { provider } = resolved.resolution;
    // A group calls no provider itself, and only a group resolves without one.
    if (node.kind === 'loop_group' || provider === undefined) return;
    visit(node, { ...resolved.resolution, provider });
  });
}

function resolveInvoked(
  invoked: DagNode,
  isGroup: boolean,
  { scope, assistantModels, aiProfile, providers }: ProviderWalkStart
): ProviderInvokingNode['resolved'] {
  try {
    if (isGroup) {
      const resolution = resolveNodeModelScope(invoked, scope, assistantModels, aiProfile);
      return { ok: true, resolution };
    }
    const resolution = resolveNodeModel(invoked, scope, assistantModels, aiProfile);
    if (providers) requireProvider(providers, resolution.provider);
    return { ok: true, resolution };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Where a run's preflight walk starts: the scope, defaults and profile dispatch resolves with. */
export type RunModelStart = Pick<ProviderWalkStart, 'scope' | 'assistantModels' | 'aiProfile'>;

/**
 * Visit every provider-invoking node with its resolved provider, throwing as the run
 * would: on a model ref that does not resolve, and on a node with no provider at all.
 * A loop_group without one is skipped; its body nodes then fail on their own.
 * Unknown providers are passed through — the caller decides how to handle them.
 */
export function visitProviderInvokingNodes(
  nodes: readonly DagNode[],
  start: RunModelStart,
  visit: (node: DagNode, provider: string) => void
): void {
  walkProviderInvokingNodes(nodes, { ...start, persistSessions: false }, ({ node, resolved }) => {
    if (!resolved.ok) throw resolved.error;
    const { provider } = resolved.resolution;
    if (provider !== undefined) visit(node, provider);
  });
}

/**
 * Collect providers used by AI nodes that CANNOT run inside a container
 * (`capabilities.containerExec === false`), recursing loop_group bodies. bash/
 * script/cancel nodes are deterministic (they exec via `docker exec` directly,
 * no provider) and are skipped. Unknown providers are
 * skipped here — they fail later with a clearer "unknown provider" error.
 */
export function collectContainerIncompatibleProviders(
  providers: ProviderRegistry,
  nodes: readonly DagNode[],
  start: RunModelStart
): Set<string> {
  const incompatible = new Set<string>();
  visitProviderInvokingNodes(nodes, start, (_node, provider) => {
    const descriptor = providers.get(provider);
    if (descriptor && !descriptor.capabilities.containerExec) incompatible.add(provider);
  });
  return incompatible;
}

/** A node that names capabilities its resolved provider cannot honour. */
export interface ScopedCapabilityMismatch {
  nodeId: string;
  provider: string;
  capabilities: ScopedCapability[];
}

/**
 * Collect AI nodes that name `mcp:`, `skills:`, `plugins:`, `tools:` or `maxBudgetUsd` while
 * their resolved provider declares that capability `false`. Unknown providers are skipped here;
 * they fail later with a clearer "unknown provider" error.
 */
export function collectScopedCapabilityMismatches(
  providers: ProviderRegistry,
  nodes: readonly DagNode[],
  start: RunModelStart
): ScopedCapabilityMismatch[] {
  const mismatches: ScopedCapabilityMismatch[] = [];
  visitProviderInvokingNodes(nodes, start, (node, provider) => {
    const descriptor = providers.get(provider);
    if (!descriptor) return;
    const capabilities = unsupportedScopedCapabilities(node, descriptor.capabilities);
    if (capabilities.length > 0) mismatches.push({ nodeId: node.id, provider, capabilities });
  });
  return mismatches;
}

/**
 * A single `output_format` issue on a provider that enforces OpenAI strict mode
 * (Codex). Reported by {@link collectStrictSchemaViolations} before any node runs.
 */
export type StrictSchemaViolation = PreparedStrictSchemaIssue & {
  /** The resolved provider that enforces the rule */
  provider: string;
  /** The node whose output_format violates the rule */
  nodeId: string;
};

/**
 * Collect output_format schema violations for providers that enforce the OpenAI
 * strict-mode object-schema rules (`requiresAllPropertiesRequired`). Walks every
 * provider-invoking node (including loop_group bodies) and reports every object
 * schema node that omits properties or does not list every property in required
 * after preparation. Unsupported conversions are also reported.
 *
 * A node pinned to a non-enforcing provider (e.g. `provider: claude`) is skipped
 * even when the workflow-level provider would enforce — that's the intended
 * opt-out: the workflow owner chose a provider that accepts optional-by-omission.
 */
export function collectStrictSchemaViolations(
  providers: ProviderRegistry,
  nodes: readonly DagNode[],
  start: RunModelStart
): StrictSchemaViolation[] {
  const violations: StrictSchemaViolation[] = [];
  visitProviderInvokingNodes(nodes, start, (node, provider) => {
    if (!providers.get(provider)?.capabilities.requiresAllPropertiesRequired) return;
    // Only nodes whose output_format is enforced by the engine — gate/loop_group
    // schemas are inert even when present, so their issues cost nothing.
    if (!isOutputFormatEnforced(node)) return;
    if (node.output_format === undefined) return;
    for (const issue of findPreparedStrictSchemaIssues(node.output_format)) {
      violations.push({ provider, nodeId: node.id, ...issue });
    }
  });
  return violations;
}

/** A `context.resume` consumer that cannot fork its source's session. */
export interface NamedResumeProblem {
  nodeId: string;
  message: string;
}

/**
 * A node in a resume scope, with the top-level node it runs under (itself at top level). For a
 * source that is a loop, `node` is the one inside it whose session the loop leaves.
 */
interface ResumeParty {
  node: DagNode;
  root: DagNode;
}

/** A `context.resume` consumer and the source it names; no source for an unknown id. */
export interface NamedResumePair {
  consumer: ResumeParty & { node: AgentNode };
  sourceId: string;
  source: ResumeParty | undefined;
}

/** The providers a pair is judged on. */
export interface NamedResumeProviders {
  /** The provider the consumer dispatches on; undefined when it is not judged. */
  consumer(pair: NamedResumePair): string | undefined;
  /** Every provider the source's session may be on; empty when none is known. */
  source(pair: NamedResumePair): readonly string[];
}

/**
 * Every `context.resume` consumer, paired with the source its scope names. A loop_group
 * body and a composed fan-out body each extend their enclosing scope; sibling bodies may
 * reuse an id, so each pairs within its own.
 */
function namedResumePairs(nodes: readonly DagNode[]): NamedResumePair[] {
  const pairs: NamedResumePair[] = [];
  collectResumePairs(nodes, new Map(), undefined, pairs);
  return pairs;
}

function collectResumePairs(
  nodes: readonly DagNode[],
  enclosing: ReadonlyMap<string, ResumeParty>,
  root: DagNode | undefined,
  pairs: NamedResumePair[]
): void {
  const parties = nodes.map(node => ({ node, root: root ?? node }));
  const scope = new Map(enclosing);
  for (const party of parties) scope.set(party.node.id, party);
  for (const party of parties) {
    const body = resumeScopeBody(party.node);
    if (body !== undefined) collectResumePairs(body, scope, party.root, pairs);
    else if (party.node.kind === 'agent' && isNodeContextResume(party.node.context)) {
      const sourceId = party.node.context.resume;
      pairs.push({
        consumer: { ...party, node: party.node },
        sourceId,
        source: sessionParty(scope.get(sourceId)),
      });
    }
  }
}

/** The party whose provider a source's session is on; none for a loop that leaves no session. */
function sessionParty(source: ResumeParty | undefined): ResumeParty | undefined {
  if (source === undefined || !isLoopGroupNode(source.node)) return source;
  const node = loopSessionNode(source.node);
  return node && { ...source, node };
}

/** The nodes a group or composed fan-out runs in its own scope. */
function resumeScopeBody(node: DagNode): readonly DagNode[] | undefined {
  const invocation = providerInvocation(node);
  if (invocation.kind === 'group') return invocation.node.loop_group.nodes;
  if (invocation.kind === 'composed') return invocation.body;
  return undefined;
}

/**
 * Judge every named resume with {@link namedResumeProblem} on the providers the caller
 * resolves, so a tier or `@alias` counts. One pair per consumer covers any chain or group
 * export: every resumer of a source forks a session whose provider was checked against
 * that source's, so each consumer meets the source's provider at dispatch. A mismatch is
 * reported only when the consumer's provider is none of the source's possible ones; with
 * none known, only the consumer's fork capability is judged.
 */
export function collectNamedResumeProblems(
  nodes: readonly DagNode[],
  providers: ProviderRegistry,
  providersOf: NamedResumeProviders
): NamedResumeProblem[] {
  return namedResumePairs(nodes).flatMap(pair => {
    const provider = providersOf.consumer(pair);
    const descriptor = provider === undefined ? undefined : providers.get(provider);
    // An unresolved or uninstalled provider is reported by its own check.
    if (provider === undefined || !descriptor) return [];
    const sources = providersOf.source(pair);
    const message = namedResumeProblem(
      pair.consumer.node.id,
      `'${pair.sourceId}'`,
      sources.includes(provider) ? undefined : sources[0],
      provider,
      descriptor.capabilities
    );
    return message === undefined ? [] : [{ nodeId: pair.consumer.node.id, message }];
  });
}

/**
 * The providers a run start judges a named resume on. A consumer is judged only when its
 * top-level node can dispatch this pass. A source's session is the one it recorded when the
 * plan reuses it, its resolved provider when it runs, and either when it may run, since the
 * walker can still reuse it once its dependencies' values are known.
 */
function runStartResumeProviders(
  resolved: ReadonlyMap<DagNode, string>,
  continuation: RunContinuation | undefined
): NamedResumeProviders {
  const runs = (party: ResumeParty): boolean => runsThisPass(party.root, continuation);
  return {
    consumer: ({ consumer }) => (runs(consumer) ? resolved.get(consumer.node) : undefined),
    source: ({ source, sourceId }) => {
      if (source === undefined) return [];
      const fate = continuation?.plan.get(source.root.id) ?? 'run';
      // A body node's session lives under its group's export key, not its own id.
      const recorded =
        fate !== 'run' && source.root.id === sourceId
          ? continuation?.nodeSessionHandles.get(sourceId)?.provider
          : undefined;
      const current = dispatches(fate) ? resolved.get(source.node) : undefined;
      return [recorded, current].filter(provider => provider !== undefined);
    },
  };
}

/** What a continued run starts from: the replay plan, and the sessions earlier passes recorded. */
export interface RunContinuation {
  plan: ReplayPlan;
  nodeSessionHandles: ReadonlyMap<string, SequentialSessionCursor>;
}

/** True when a top-level node can dispatch this pass; without a continuation every node can. */
function runsThisPass(node: DagNode, continuation: RunContinuation | undefined): boolean {
  return dispatches(continuation?.plan.get(node.id) ?? 'run');
}

/**
 * Refuse a run before ANY node runs, so no node spends (and no container work starts) in
 * a run that a later node would fail: a node whose MCP servers, skills, plugins or tools
 * cannot load, a node whose `maxBudgetUsd` its provider cannot enforce, a node whose
 * provider cannot report cost in a run with `budget.max_spend_usd` (every node counts,
 * including one on a `when:` branch the run may not take), a `context: same` or
 * `persist_session` node whose provider cannot resume a session, a `context.resume` node whose source runs on another provider or whose
 * provider cannot fork a session, a container run whose AI nodes resolve to a provider
 * that cannot spawn in-container (no silent downgrade to the host: the user asked for
 * isolation and must get it or a clear error), or an AI node whose `output_format` a strict provider rejects at its first
 * turn (OpenAI/Codex requires explicit object properties and complete required coverage;
 * this applies on the host too). On a continued run, `continuation.plan` says which nodes
 * are checked: those it reuses or replays as failed never dispatch, and are judged only
 * as the source of a named resume, on the session they recorded.
 */
export function assertRunCapabilities(
  providers: ProviderRegistry,
  workflow: Pick<ResolvedWorkflow, 'name' | 'nodes' | 'persist_sessions' | 'budget'>,
  start: RunModelStart,
  execContext: ExecutionContext,
  continuation?: RunContinuation
): void {
  const runs = workflow.nodes.filter(node => runsThisPass(node, continuation));
  const capabilityMismatches = collectScopedCapabilityMismatches(providers, runs, start);
  if (capabilityMismatches.length > 0) {
    throw new Error(scopedCapabilityMismatchMessage(capabilityMismatches));
  }

  const resolvedProviders = new Map<DagNode, string>();
  walkProviderInvokingNodes(
    runs,
    { ...start, persistSessions: workflow.persist_sessions === true },
    ({ node, resolved, persistSessionsDefault }) => {
      const provider = resolved.ok ? resolved.resolution.provider : undefined;
      const descriptor = provider === undefined ? undefined : providers.get(provider);
      if (provider === undefined || !descriptor) return;
      resolvedProviders.set(node, provider);
      const spendProblem = spendCeilingCapabilityProblem(
        workflow.budget,
        node.id,
        provider,
        descriptor.capabilities
      );
      if (spendProblem !== undefined) throw new Error(spendProblem);
      const problem = sessionCapabilityProblem(
        node,
        persistSessionsDefault,
        provider,
        descriptor.capabilities
      );
      if (problem?.level === 'error') throw new Error(problem.message);
    }
  );
  const [resumeProblem] = collectNamedResumeProblems(
    workflow.nodes,
    providers,
    runStartResumeProviders(resolvedProviders, continuation)
  );
  if (resumeProblem) throw new Error(resumeProblem.message);

  if (execContext.kind === 'container') {
    const incompatible = collectContainerIncompatibleProviders(providers, runs, start);
    if (incompatible.size > 0) {
      const list = [...incompatible].sort().join(', ');
      throw new Error(
        `Provider${incompatible.size === 1 ? '' : 's'} '${list}' cannot run inside a ` +
          'container yet (containerExec capability). Use provider claude, or run without ' +
          '--container.'
      );
    }
  }

  const violations = collectStrictSchemaViolations(providers, runs, start);
  if (violations.length === 0) return;
  const [first] = violations;
  const more = violations.length > 1 ? ` (+${violations.length - 1} more)` : '';
  const location =
    `output_format schema strict-mode violation: workflow '${workflow.name}', ` +
    `node '${first.nodeId}', ${first.schemaPath}`;
  if (first.kind === 'unsupported-conversion') {
    throw new Error(
      `${location}: Provider '${first.provider}' rejects this schema. ${first.message}${more}`
    );
  }
  if (first.kind === 'missing-properties') {
    throw new Error(
      `${location} is an object schema without 'properties'${more}. ` +
        `Provider '${first.provider}' (OpenAI strict mode) rejects it. ` +
        'Declare the object properties and list every property in required; ' +
        'use a nullable object (e.g. type: ["object","null"]) when the value may be absent.'
    );
  }
  throw new Error(
    `${location} declares ${first.missing.join(', ')} not in 'required'${more}. ` +
      `Provider '${first.provider}' (OpenAI strict mode) rejects it. ` +
      'List every property in required; express optionality in-type ' +
      '(e.g. a ["string","null"] union or an enum sentinel).'
  );
}
