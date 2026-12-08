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
  type GateNode,
  type IncludeDirective,
  type LoopGroupNode,
  type LoopNode,
  type ResolvedWorkflow,
  isIncludeDirective,
  isNodeContextResume,
  isOutputFormatEnforced,
  namedResumeProblem,
  sessionCapabilityProblem,
} from '../schemas';
import type { ResolvedAiProfile } from '../model-validation';
import {
  type WorkflowModelScope,
  loopGroupBodyModelScope,
  resolveNodeModel,
  resolveNodeModelScope,
} from '../node-model-resolution';
import { gateReworkNode } from '../gate-rework';
import { readComposedFanOutBody } from '../compiled-command';
import {
  type ScopedCapability,
  scopedCapabilityMismatchMessage,
  unsupportedScopedCapabilities,
} from './provider-resolution';

/**
 * How a node can reach a provider. Agent and loop nodes invoke one; a loop_group scopes
 * the provider its body inherits; an approval gate reaches one only through its
 * `on_reject` rework turn, carried here as the agent node that turn runs. Every other
 * kind is execution or coordination and never calls a provider.
 */
export type ProviderInvocation =
  | { kind: 'invokes'; node: AgentNode | LoopNode }
  | { kind: 'group'; node: LoopGroupNode }
  | { kind: 'gate_rework'; node: GateNode; rework: AgentNode }
  /** A composed fan-out: each instance runs `body` in the fan-out's own scope. */
  | { kind: 'composed'; body: readonly DagNode[] }
  | { kind: 'none' };

/**
 * The one classification both preflight walkers select nodes by: the capability walker
 * below and the credential walker in run-preflight.ts. The switch is exhaustive, so a new
 * node kind does not compile until it is classified here.
 */
export function providerInvocation(node: DagNode | IncludeDirective): ProviderInvocation {
  switch (node.kind) {
    case 'agent':
    case 'loop':
      return { kind: 'invokes', node };
    case 'loop_group':
      return { kind: 'group', node };
    case 'gate': {
      const rework = node.decisions.find(d => d.rework !== undefined)?.rework;
      return rework
        ? { kind: 'gate_rework', node, rework: gateReworkNode(node, rework.prompt) }
        : { kind: 'none' };
    }
    case 'compose_fan_out': {
      const body = readComposedFanOutBody(node);
      return body ? { kind: 'composed', body } : { kind: 'none' };
    }
    case 'exec':
    case 'halt':
    case 'wait':
    case 'workflow':
    case 'include':
      return { kind: 'none' };
  }
}

/** One node that can reach a provider, and what resolving its provider gave. */
export interface ProviderInvokingNode {
  /** The authored node: an agent, loop, loop_group, or a gate with a rework turn. */
  node: DagNode;
  /** The node the provider runs: `node` itself, or a gate's rework turn. */
  invoked: DagNode;
  /**
   * The `persist_sessions` default the node runs with: the workflow's at top level and
   * in a composed fan-out body, false inside a loop_group body, which the executor runs
   * without it.
   */
  persistSessionsDefault: boolean;
  /**
   * The run's own resolution of `invoked`; a group's body inherits its scope. Only a group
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
  nodes: readonly (DagNode | IncludeDirective)[],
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
    const invoked = invocation.kind === 'gate_rework' ? invocation.rework : invocation.node;
    const resolved = resolveInvoked(invoked, invocation.kind === 'group', start);
    visit({ node: invocation.node, invoked, resolved, persistSessionsDefault: persistSessions });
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

/** The scope a preflight walk starts from: only the provider is known. */
function workflowProviderScope(workflowProvider: string | undefined): WorkflowModelScope {
  return {
    provider: workflowProvider,
    providerOrigin: 'workflow',
    model: undefined,
    preset: undefined,
    tier: undefined,
    effort: undefined,
  };
}

/**
 * Visit every provider-invoking node with its resolved provider, throwing as the run
 * would: on a model ref that does not resolve, and on a node with no provider at all.
 * A loop_group without one is skipped; its body nodes then fail on their own.
 * Unknown providers are passed through — the caller decides how to handle them.
 */
export function visitProviderInvokingNodes(
  nodes: readonly (DagNode | IncludeDirective)[],
  workflowProvider: string | undefined,
  aiProfile: ResolvedAiProfile | undefined,
  visit: (node: DagNode, provider: string) => void
): void {
  walkProviderInvokingNodes(
    nodes,
    {
      scope: workflowProviderScope(workflowProvider),
      assistantModels: {},
      aiProfile,
      persistSessions: false,
    },
    ({ node, resolved }) => {
      if (!resolved.ok) throw resolved.error;
      const { provider } = resolved.resolution;
      if (provider !== undefined) visit(node, provider);
    }
  );
}

/**
 * Collect providers used by AI nodes that CANNOT run inside a container
 * (`capabilities.containerExec === false`), recursing loop_group bodies. bash/
 * script/cancel nodes are deterministic (they exec via `docker exec` directly,
 * no provider) and are skipped; an approval node counts only when it has an
 * `on_reject` reprompt (the one AI turn it can spawn). Unknown providers are
 * skipped here — they fail later with a clearer "unknown provider" error.
 */
export function collectContainerIncompatibleProviders(
  providers: ProviderRegistry,
  nodes: readonly DagNode[],
  workflowProvider: string | undefined,
  aiProfile?: ResolvedAiProfile
): Set<string> {
  const incompatible = new Set<string>();
  visitProviderInvokingNodes(nodes, workflowProvider, aiProfile, (_node, provider) => {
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
 * Collect AI nodes that name `mcp:`, `skills:`, `plugins:` or `tools:` while their resolved
 * provider declares that capability `false`. Unknown providers are skipped here;
 * they fail later with a clearer "unknown provider" error.
 */
export function collectScopedCapabilityMismatches(
  providers: ProviderRegistry,
  nodes: readonly DagNode[],
  workflowProvider: string | undefined,
  aiProfile?: ResolvedAiProfile
): ScopedCapabilityMismatch[] {
  const mismatches: ScopedCapabilityMismatch[] = [];
  visitProviderInvokingNodes(nodes, workflowProvider, aiProfile, (node, provider) => {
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
  nodes: readonly (DagNode | IncludeDirective)[],
  workflowProvider: string | undefined,
  aiProfile?: ResolvedAiProfile
): StrictSchemaViolation[] {
  const violations: StrictSchemaViolation[] = [];
  visitProviderInvokingNodes(nodes, workflowProvider, aiProfile, (node, provider) => {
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
 * Pair every `context.resume` consumer with its source and judge the pair with
 * {@link namedResumeProblem}, on the providers `providerOf` gives: the caller's own walk of
 * resolved providers, so a tier or `@alias` counts. One pair per consumer covers any chain
 * or group export: every resumer of a source forks a session whose provider was checked
 * against that source's, so each consumer meets the source's provider at dispatch.
 *
 * A consumer whose provider is unresolved or not installed is skipped; that is reported
 * elsewhere. A source that is an unexpanded include has no known provider, so only the
 * consumer's fork capability is judged.
 */
export function collectNamedResumeProblems(
  nodes: readonly (DagNode | IncludeDirective)[],
  providerOf: (node: DagNode) => string | undefined,
  providers: ProviderRegistry
): NamedResumeProblem[] {
  const problems: NamedResumeProblem[] = [];
  collectScopedNamedResumeProblems(nodes, new Map(), providerOf, providers, problems);
  return problems;
}

/**
 * One scope level: the enclosing scope plus this level's nodes. A loop_group body and a
 * composed fan-out body each extend their enclosing scope; sibling bodies may reuse an id,
 * so each pairs within its own.
 */
function collectScopedNamedResumeProblems(
  nodes: readonly (DagNode | IncludeDirective)[],
  enclosing: ReadonlyMap<string, DagNode>,
  providerOf: (node: DagNode) => string | undefined,
  providers: ProviderRegistry,
  problems: NamedResumeProblem[]
): void {
  const scope = new Map(enclosing);
  for (const node of nodes) if (!isIncludeDirective(node)) scope.set(node.id, node);
  for (const node of nodes) {
    const invocation = providerInvocation(node);
    if (invocation.kind === 'group' || invocation.kind === 'composed') {
      const body = invocation.kind === 'group' ? invocation.node.loop_group.nodes : invocation.body;
      collectScopedNamedResumeProblems(body, scope, providerOf, providers, problems);
      continue;
    }
    if (isIncludeDirective(node) || node.kind !== 'agent') continue;
    if (!isNodeContextResume(node.context)) continue;
    const provider = providerOf(node);
    const descriptor = provider === undefined ? undefined : providers.get(provider);
    if (provider === undefined || !descriptor) continue;
    const sourceId = node.context.resume;
    const source = scope.get(sourceId);
    const message = namedResumeProblem(
      node.id,
      `'${sourceId}'`,
      source === undefined ? undefined : providerOf(source),
      provider,
      descriptor.capabilities
    );
    if (message !== undefined) problems.push({ nodeId: node.id, message });
  }
}

/**
 * Refuse a run before ANY node runs, so no node spends (and no container work starts) in
 * a run that a later node would fail: a node whose MCP servers, skills or plugins cannot
 * load, a `context: same` or `persist_session` node whose provider cannot resume a
 * session, a `context.resume` node whose source runs on another provider or whose
 * provider cannot fork a session, a container run whose AI nodes resolve to a provider
 * that cannot spawn in-container (no silent downgrade to the host: the user asked for
 * isolation and must get it or a clear error), or an AI node whose `output_format` a strict provider rejects at its first
 * turn (OpenAI/Codex requires explicit object properties and complete required coverage;
 * this applies on the host too).
 */
export function assertRunCapabilities(
  providers: ProviderRegistry,
  workflow: Pick<ResolvedWorkflow, 'name' | 'nodes' | 'persist_sessions'>,
  workflowProvider: string | undefined,
  aiProfile: ResolvedAiProfile | undefined,
  execContext: ExecutionContext
): void {
  const capabilityMismatches = collectScopedCapabilityMismatches(
    providers,
    workflow.nodes,
    workflowProvider,
    aiProfile
  );
  if (capabilityMismatches.length > 0) {
    throw new Error(scopedCapabilityMismatchMessage(capabilityMismatches));
  }

  const resolvedProviders = new Map<DagNode, string>();
  walkProviderInvokingNodes(
    workflow.nodes,
    {
      scope: workflowProviderScope(workflowProvider),
      assistantModels: {},
      aiProfile,
      persistSessions: workflow.persist_sessions === true,
    },
    ({ node, resolved, persistSessionsDefault }) => {
      const provider = resolved.ok ? resolved.resolution.provider : undefined;
      const descriptor = provider === undefined ? undefined : providers.get(provider);
      if (provider === undefined || !descriptor) return;
      resolvedProviders.set(node, provider);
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
    node => resolvedProviders.get(node),
    providers
  );
  if (resumeProblem) throw new Error(resumeProblem.message);

  if (execContext.kind === 'container') {
    const incompatible = collectContainerIncompatibleProviders(
      providers,
      workflow.nodes,
      workflowProvider,
      aiProfile
    );
    if (incompatible.size > 0) {
      const list = [...incompatible].sort().join(', ');
      throw new Error(
        `Provider${incompatible.size === 1 ? '' : 's'} '${list}' cannot run inside a ` +
          'container yet (containerExec capability). Use provider claude, or run without ' +
          '--container.'
      );
    }
  }

  const violations = collectStrictSchemaViolations(
    providers,
    workflow.nodes,
    workflowProvider,
    aiProfile
  );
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
