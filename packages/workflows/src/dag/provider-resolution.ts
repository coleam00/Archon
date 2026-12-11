import {
  type ProviderRegistry,
  type NodeConfig,
  type ProviderCapabilities,
  type SendQueryOptions,
  type SkillDiscovery,
  declaredSkillRoots,
  parseMcpConfigText,
  requireProvider,
  isEffortRung,
  withUserCredentials,
} from '@archon/provider-contract';
import {
  DEFAULT_SETTING_SOURCES,
  findInstalledSkillNames,
  parseSettingSources,
  resolveSkillDirectoriesFromRoots,
  skillSearchRoots,
} from '@archon/paths/skills';
import {
  type ModelAliasPreset,
  type ResolvedAiProfile,
  type TierName,
  resolvePresetEffort,
} from '../model-validation';
import {
  type DagNode,
  type EffortLevel,
  type NodeMcp,
  type NodeSkill,
  mcpDeclaration,
  skillDeclaration,
} from '../schemas';
import type { SkillUnavailable } from '../schemas/node-execution';
import { droppedLoopAgents } from '../schemas/loop-node';
import { type McpPathResolution, resolveMcpPath, missingMcpConfigMessage } from '../mcp-path';
import type { McpUnavailable } from '../schemas/node-execution';
import { capturedSourceReadGuard } from '../workflow-source';
import { type WorkflowScopedField, isWorkflowScoped } from '../compiled-command';
import {
  type NodeModelResolution,
  type ResolutionOrigin,
  type WorkflowModelScope,
  providerConflictKey,
  providerConflictMessage,
  resolveNodeModel,
  assistantModelDefaults,
} from '../node-model-resolution';
import { safeSendMessage } from '../platform-messages';
import { spendCeilingCapabilityProblem } from '../run-budget';
import { getLog } from './log';
import type { RunLayersContext, WorkflowLevelOptions } from './run-context';
import { providerInvocation } from './provider-invocation';
import type { ScopedCapabilityMismatch } from './capability-preflight';

export function applyPresetOptions(
  providers: ProviderRegistry,
  provider: string,
  preset: ModelAliasPreset | undefined,
  node: DagNode,
  declaredEffort: EffortLevel | undefined,
  nodeConfig: NodeConfig
): void {
  if (!preset) return;

  // An effort declared on the node or workflow outranks the preset's. Passed in
  // rather than re-derived so this cannot disagree with the chain that builds
  // `nodeConfig.effort` below — the two disagreeing is exactly what made an
  // explicit `effort:` on a Codex node suppress its tier's effort and apply
  // nothing at all (#2556).
  if (preset.effort === undefined || declaredEffort !== undefined) return;

  // Shared with the chat orchestrator's `applyPresetToRequestOptions`, so the
  // same tier cannot mean one depth in a workflow and another in chat. The
  // classifier returns the reason; each caller keeps its own event namespace.
  const decision = resolvePresetEffort(providers, provider, preset.effort);
  if (!decision.ok) {
    // Warn rather than silently drop it — fail-loud per the project's fail-fast
    // guideline. `unsupported` means the resolved provider has no reasoning
    // control at all (e.g. a `tiers:` entry sets `effort` on such a provider's tier).
    getLog().warn(
      { provider, effort: preset.effort, nodeId: node.id, valid: decision.valid },
      decision.reason === 'unsupported'
        ? 'dag.preset_effort_unsupported'
        : 'dag.preset_effort_unknown'
    );
    return;
  }
  nodeConfig.effort = preset.effort;
}

/** What a node's `mcp:` declaration hands its provider for one attempt. */
export type NodeMcpResolution =
  | Extract<McpPathResolution, { kind: 'read_error' }>
  | { kind: 'none' }
  /**
   * The provider loads `path`; `servers` are the names the file declares, if usable.
   * `invalid` is why the provider will refuse the file, when it will.
   */
  | { kind: 'load'; path: string; servers: Set<string>; invalid?: string }
  | { kind: 'missing'; path: string; servers: Set<string>; diagnostic: string }
  /** An optional declaration the node runs without. */
  | { kind: 'unavailable'; fullPath: string; record: McpUnavailable; diagnostic?: string };

/**
 * Decide whether a node's MCP servers reach its provider. Missing required files and
 * readable invalid config still reach the provider, which refuses them; `invalid` and
 * `diagnostic` carry the reason so `archon validate` reports the same one. I/O errors
 * retain their cause for the executor. An optional declaration is withheld when the
 * provider cannot load MCP servers, or when its config file does not exist.
 */
export async function resolveNodeMcp(
  mcp: NodeMcp | undefined,
  capabilities: Pick<ProviderCapabilities, 'mcp'>,
  cwd: string,
  homeYamlDirectory?: string,
  verifiedFiles?: ReadonlySet<string>
): Promise<NodeMcpResolution> {
  const declaration = mcpDeclaration(mcp);
  if (declaration === undefined) return { kind: 'none' };
  const { path, optional } = declaration;
  const selected = await resolveMcpPath(
    path,
    cwd,
    homeYamlDirectory,
    capturedSourceReadGuard(verifiedFiles)
  );
  const fullPath = selected.kind === 'missing' ? selected.attemptedPaths[0] : selected.path;
  const parsed =
    selected.kind === 'found' ? parseMcpConfigText(selected.content, fullPath) : undefined;
  const servers = parsed?.ok ? Object.keys(parsed.servers) : parsed?.serverNames;
  if (optional && !capabilities.mcp) {
    return {
      kind: 'unavailable',
      fullPath,
      record: { path, reason: 'provider_unsupported', ...(servers ? { servers } : {}) },
    };
  }
  if (selected.kind === 'read_error') return selected;
  if (selected.kind === 'missing') {
    const diagnostic = missingMcpConfigMessage(path, selected.attemptedPaths);
    if (optional) {
      return {
        kind: 'unavailable',
        fullPath,
        record: { path, reason: 'config_missing' },
        diagnostic,
      };
    }
    return { kind: 'missing', path: fullPath, servers: new Set(), diagnostic };
  }
  return {
    kind: 'load',
    path: fullPath,
    servers: new Set(servers),
    ...(parsed?.ok === false ? { invalid: parsed.error } : {}),
  };
}

/** Where one provider looks for a node's skills. `sources` undefined keeps every declared root. */
export interface SkillResolutionScope {
  cwd: string;
  discovery: SkillDiscovery | undefined;
  env: Record<string, string | undefined> | undefined;
  sources: readonly ('project' | 'user')[] | undefined;
}

/** Skill directories the provider searches for this node. Same roots validation checks. */
export function enabledSkillSearchRoots(scope: SkillResolutionScope): string[] {
  const { cwd, discovery, env, sources } = scope;
  if (discovery === undefined) return skillSearchRoots(cwd);
  return declaredSkillRoots(discovery, cwd, {
    includeProject: sources?.includes('project') ?? true,
    includeUser: sources?.includes('user') ?? true,
    env,
  });
}

/**
 * The setting-source scopes whose skill roots a node's provider searches: the node's
 * own `settingSources`, else the install's `assistants.<provider>.settingSources`,
 * else the default. Undefined for a provider without the capability, which keeps every
 * declared root.
 */
export function nodeSkillSources(
  node: DagNode,
  capabilities: Pick<ProviderCapabilities, 'settingSources'>,
  assistant: unknown
): readonly ('project' | 'user')[] | undefined {
  if (!capabilities.settingSources) return undefined;
  const configured =
    assistant !== null && typeof assistant === 'object' && 'settingSources' in assistant
      ? assistant.settingSources
      : undefined;
  return node.settingSources ?? parseSettingSources(configured) ?? DEFAULT_SETTING_SOURCES;
}

/** Names the provider receives, and the optional skills withheld from it. */
export interface NodeSkillsResolution {
  /** Undefined when the node declares no `skills` list. */
  names: string[] | undefined;
  unavailable: SkillUnavailable[];
}

/**
 * An optional skill is withheld when the provider cannot load skills, or when no
 * SKILL.md exists in the directories it will search and the skill's directory is
 * not installed outside those directories. A directory outside the enabled roots
 * stays in the list so the provider's unreachable-skill error still fires. A
 * required name is always passed through.
 */
export function resolveNodeSkills(
  skills: readonly NodeSkill[] | undefined,
  canLoadSkills: boolean,
  scope: SkillResolutionScope
): NodeSkillsResolution {
  if (skills === undefined) return { names: undefined, unavailable: [] };
  const names: string[] = [];
  const unavailable: SkillUnavailable[] = [];
  for (const entry of skills) {
    const declared = skillDeclaration(entry);
    if (!declared.optional) {
      names.push(declared.name);
      continue;
    }
    if (!canLoadSkills) {
      unavailable.push({ name: declared.name, reason: 'provider_unsupported' });
      continue;
    }
    if (optionalSkillKept(declared.name, scope)) names.push(declared.name);
    else unavailable.push({ name: declared.name, reason: 'not_installed' });
  }
  return { names, unavailable };
}

function optionalSkillKept(name: string, scope: SkillResolutionScope): boolean {
  const searchRoots = enabledSkillSearchRoots(scope);
  if (resolveSkillDirectoriesFromRoots(searchRoots, [name]).missing.length === 0) return true;
  const enabled = new Set(searchRoots);
  const outside = [
    ...new Set([
      ...skillSearchRoots(scope.cwd),
      ...(scope.discovery === undefined
        ? []
        : declaredSkillRoots(scope.discovery, scope.cwd, { env: scope.env })),
    ]),
  ].filter(root => !enabled.has(root));
  return findInstalledSkillNames(outside, [name]).length > 0;
}

type ProviderResolutionContext = Pick<
  RunLayersContext,
  | 'deps'
  | 'workflowProvider'
  | 'workflowModel'
  | 'config'
  | 'platform'
  | 'conversationId'
  | 'workflowRun'
  | 'workflowLevelOptions'
  | 'aiProfile'
  | 'workflowPreset'
  | 'execContext'
  | 'runBudget'
>;

/**
 * Where the run resolves a node's provider and model from: its workflow-level scope, the
 * assistants' default models, and its AI profile. Dispatch resolves every node from this,
 * and the run-start preflight walks the same start, so both judge the same providers.
 */
export function runModelStart(
  run: Pick<
    RunLayersContext,
    | 'workflowProvider'
    | 'workflowModel'
    | 'workflowPreset'
    | 'workflowLevelOptions'
    | 'config'
    | 'aiProfile'
  >
): {
  scope: WorkflowModelScope;
  assistantModels: Readonly<Record<string, string | undefined>>;
  aiProfile: ResolvedAiProfile | undefined;
} {
  return {
    scope: {
      provider: run.workflowProvider,
      model: run.workflowModel,
      preset: run.workflowPreset,
      tier: run.workflowLevelOptions.workflowTier,
      effort: run.workflowLevelOptions.effort,
      // Only used to LABEL an inherited provider in a dry run; the executor discards it.
      providerOrigin: 'workflow',
    },
    assistantModels: assistantModelDefaults(run.config),
    aiProfile: run.aiProfile,
  };
}

/**
 * Resolve per-node provider and model.
 * Node-level overrides take precedence over workflow defaults.
 *
 * Provider-agnostic: builds universal base options + raw nodeConfig.
 * The provider internally translates nodeConfig to SDK-specific options.
 * Capability warnings inform users when features are unsupported.
 */
export async function resolveNodeProviderAndModel(
  ctx: ProviderResolutionContext,
  node: DagNode,
  {
    resolveAiText,
    warnedProviderConflicts,
  }: {
    /**
     * Resolve workflow variables and `$node.output` refs in the node's AI-configuration
     * text (#2476/#1764). Required rather than optional so a new call site has to decide:
     * omitting it silently ships `$ARTIFACTS_DIR` and `$plan.output` to the provider as
     * literal text, which is the defect this closes. Pass `text => text` only where the
     * node is engine-synthesised and cannot carry these fields.
     */
    resolveAiText: (text: string) => string;
    /**
     * Provider/model conflicts already reported this run, seeded with the workflow-level
     * one run dispatch reports. A conflict declared once at workflow level is collapsed
     * onto every node (#1764), so without de-duplication one authoring mistake produces
     * one chat message per node.
     */
    warnedProviderConflicts: Set<string> | undefined;
  }
): Promise<{
  provider: string;
  model: string | undefined;
  options: SendQueryOptions | undefined;
  tier?: TierName;
  effort?: EffortLevel;
  preset?: ModelAliasPreset;
}> {
  const { config, workflowLevelOptions } = ctx;
  const providers = ctx.deps.providers;
  // The chain itself lives in node-model-resolution.ts so `workflow dry-run` reports the
  // same answer this produces (#1764). Everything below is the part a dry run must NOT
  // do: warn the user, throw, and build provider options.
  const start = runModelStart(ctx);
  const resolution = resolveNodeModel(node, start.scope, start.assistantModels, start.aiProfile);
  const { provider, model, preset: effectivePreset, declaredEffort, effort } = resolution;
  if (resolution.providerConflict) {
    await warnProviderConflict(ctx, node, resolution.providerConflict, warnedProviderConflicts);
  }

  // Get provider capabilities for capability warnings (static lookup, no instantiation)
  const caps = requireProvider(providers, provider).capabilities;
  assertDispatchCapabilities(ctx, node, provider, caps);
  const ignored = ignoredNodeFields(node, provider, caps, {
    effort,
    effortOrigin: resolution.effortOrigin,
    workflowOptions: workflowLevelOptions,
    envVars: config.envVars,
  }).map(({ field }) => field);

  const aiFields = resolveNodeAiFields(node, workflowLevelOptions, resolveAiText);
  const baseOptions = baseQueryOptions(ctx, node, provider, model, aiFields);
  const nodeConfig = buildNodeConfig(node, workflowLevelOptions, caps, declaredEffort, aiFields);

  // Pass assistantConfig from config — provider parses internally
  const assistantConfig: Record<string, unknown> = { ...(config.assistants[provider] ?? {}) };
  applyPresetOptions(providers, provider, effectivePreset, node, declaredEffort, nodeConfig);
  if (ignored.length > 0) await warnIgnoredFields(ctx, node, provider, ignored);

  // `webSearchMode:` has no node-level form and no other consumer, so the
  // workflow-level value is the only value — written only where it is read.
  if (provider === 'codex' && workflowLevelOptions.webSearchMode !== undefined) {
    assistantConfig.webSearchMode = workflowLevelOptions.webSearchMode;
  }

  // `node.model` is the original ref (e.g. "large"); `model` is the resolved
  // string (e.g. "opus"). Surface `tier` when the ref was a tier keyword — from
  // the node's own `model`, or (when the node inherits the workflow-level model)
  // from the workflow tier, mirroring the effectivePreset inheritance condition.
  return {
    provider,
    model,
    options: { ...baseOptions, nodeConfig, assistantConfig },
    tier: resolution.tier,
    effort: reportedEffort(nodeConfig, assistantConfig),
    preset: effectivePreset,
  };
}

/** Warn once per run, in the log and in chat, that a node's model ref overrides its provider. */
async function warnProviderConflict(
  ctx: Pick<ProviderResolutionContext, 'platform' | 'conversationId' | 'workflowRun'>,
  node: DagNode,
  conflict: NonNullable<NodeModelResolution['providerConflict']>,
  warnedProviderConflicts: Set<string> | undefined
): Promise<void> {
  const conflictKey = providerConflictKey(conflict);
  if (warnedProviderConflicts?.has(conflictKey)) return;
  warnedProviderConflicts?.add(conflictKey);
  const workflowRunId = ctx.workflowRun.id;
  getLog().warn(
    {
      nodeId: node.id,
      configuredProvider: conflict.declared,
      resolvedProvider: conflict.resolved,
      modelRef: conflict.modelRef,
    },
    'dag.model_provider_conflict'
  );
  const delivered = await safeSendMessage(
    ctx.platform,
    ctx.conversationId,
    `Warning: ${providerConflictMessage(`Node '${node.id}'`, conflict)}`,
    { workflowId: workflowRunId, nodeName: node.id }
  );
  if (!delivered) {
    getLog().error(
      { nodeId: node.id, workflowRunId },
      'dag.model_provider_conflict_warning_delivery_failed'
    );
  }
}

/** Capabilities a node cannot run without fail the dispatch instead of warning. */
function assertDispatchCapabilities(
  ctx: Pick<ProviderResolutionContext, 'execContext' | 'runBudget'>,
  node: DagNode,
  provider: string,
  caps: ProviderCapabilities
): void {
  // Keep the container capability check at dispatch as well as preflight: every
  // actual turn must honour the requested execution context.
  if (ctx.execContext.kind === 'container' && !caps.containerExec) {
    throw new Error(
      `Provider '${provider}' cannot run inside a container yet (containerExec ` +
        'capability). Use provider claude, or run without --container.'
    );
  }

  // Re-check scoped capabilities at the actual dispatch boundary.
  const unscoped = unsupportedScopedCapabilities(node, caps);
  if (unscoped.length > 0) {
    throw new Error(
      scopedCapabilityMismatchMessage([{ nodeId: node.id, provider, capabilities: unscoped }])
    );
  }

  // Backstop for the run-start refusal: before the attempt reserves a work unit or calls
  // the provider, so a spend ceiling is never charged with a cost it cannot see.
  const spendProblem = spendCeilingCapabilityProblem(
    ctx.runBudget?.limits,
    node.id,
    provider,
    caps
  );
  if (spendProblem !== undefined) throw new Error(spendProblem);
}

/** What the ignored-field decision reads besides the node and its provider. */
export interface IgnoredFieldContext {
  /** The reasoning depth the node asks for: declared on it or its workflow, else its tier's. */
  effort: EffortLevel | undefined;
  /** Where `effort` came from, as the resolution chain reports it. */
  effortOrigin: ResolutionOrigin;
  workflowOptions: Pick<WorkflowLevelOptions, 'fallbackModel' | 'sandbox' | 'webSearchMode'>;
  envVars: Record<string, string> | undefined;
}

/** A field the provider ignores, and where the node got it. */
export interface IgnoredField {
  field: string;
  /** `model ref` is the node's tier or `@alias`; `config` is the install's env vars. */
  source: 'node' | 'workflow' | 'model ref' | 'config';
}

/**
 * Fields the node sets that its provider does not support, so the run ignores them.
 * The run warns with this list when it dispatches the node and `archon validate`
 * reports the same list, so neither can name a field the other does not.
 */
export function ignoredNodeFields(
  node: DagNode,
  provider: string,
  caps: ProviderCapabilities,
  { effort, effortOrigin, workflowOptions, envVars }: IgnoredFieldContext
): IgnoredField[] {
  const inherited = (own: unknown, workflow: unknown): IgnoredField['source'] | undefined =>
    own !== undefined ? 'node' : workflow !== undefined ? 'workflow' : undefined;
  // A value the collapse pushed from the workflow scope was written at workflow level.
  const scoped = (field: WorkflowScopedField, own: unknown, workflow: unknown) =>
    own !== undefined && isWorkflowScoped(node, field) ? 'workflow' : inherited(own, workflow);
  const capChecks: [string, keyof ProviderCapabilities, IgnoredField['source'] | undefined][] = [
    ['hooks', 'hooks', inherited(node.hooks, undefined)],
    [
      'effort',
      'effortControl',
      effort === undefined
        ? undefined
        : effortOrigin === 'workflow' || effortOrigin === 'model ref'
          ? effortOrigin
          : isWorkflowScoped(node, 'effort')
            ? 'workflow'
            : 'node',
    ],
    [
      'fallbackModel',
      'fallbackModel',
      scoped('fallbackModel', node.fallbackModel, workflowOptions.fallbackModel),
    ],
    ['sandbox', 'sandbox', scoped('sandbox', node.sandbox, workflowOptions.sandbox)],
    ['settingSources', 'settingSources', inherited(node.settingSources, undefined)],
    [
      'env',
      'envInjection',
      envVars !== undefined && Object.keys(envVars).length > 0 ? 'config' : undefined,
    ],
  ];
  const ignored = capChecks.flatMap(([field, cap, source]) =>
    source !== undefined && !caps[cap] ? [{ field, source }] : []
  );

  // `webSearchMode:` is Codex's alone — no other provider reads it, and #2556
  // decided it keeps no node-level form, making it the single workflow-level
  // field with no per-node counterpart. There is deliberately no
  // ProviderCapabilities axis for one provider's one field, so capChecks above
  // cannot see it.
  //
  // Reasoning depth is NOT in this category: workflow-level `effort:` is one
  // provider-agnostic field and needs no Codex branch.
  if (provider !== 'codex' && workflowOptions.webSearchMode !== undefined) {
    ignored.push({ field: 'webSearchMode', source: 'workflow' });
  }
  return ignored;
}

/** The warning for fields a node's provider ignores, as the run sends it and validate reports it. */
export function ignoredFieldsMessage(
  nodeId: string,
  provider: string,
  fields: readonly string[]
): string {
  const one = fields.length === 1;
  return `Node '${nodeId}' uses ${fields.join(', ')} but ${provider} doesn't support ${one ? 'it' : 'them'} — ${one ? 'this will be' : 'these will be'} ignored.`;
}

interface NodeAiFields {
  systemPrompt: string | undefined;
  agents: NodeConfig['agents'];
  fallbackModel: string | undefined;
}

/**
 * Resolved, never mutated in place: the node object is the shared definition and a loop
 * or a resume would otherwise substitute into an already-substituted string.
 */
function resolveNodeAiFields(
  node: DagNode,
  workflowLevelOptions: ProviderResolutionContext['workflowLevelOptions'],
  resolveAiText: (text: string) => string
): NodeAiFields {
  const systemPrompt =
    node.systemPrompt !== undefined ? resolveAiText(node.systemPrompt) : undefined;
  const agents =
    node.agents !== undefined
      ? Object.fromEntries(
          Object.entries(node.agents).map(([id, agent]) => [
            id,
            {
              ...agent,
              prompt: resolveAiText(agent.prompt),
              description: resolveAiText(agent.description),
            },
          ])
        )
      : undefined;
  return {
    systemPrompt,
    agents,
    fallbackModel: node.fallbackModel ?? workflowLevelOptions.fallbackModel,
  };
}

/** Universal options every provider reads. */
function baseQueryOptions(
  ctx: Pick<ProviderResolutionContext, 'config' | 'execContext'>,
  node: DagNode,
  provider: string,
  model: string | undefined,
  { systemPrompt, fallbackModel }: NodeAiFields
): SendQueryOptions {
  const { config, execContext } = ctx;
  const baseOptions: SendQueryOptions = {};
  if (model) baseOptions.model = model;
  // Only annotate options with the execution context when running in a container
  // (Phase B). Host is the default/absent case, so host runs produce byte-identical
  // options — the provider infers host behavior from the missing field.
  if (execContext.kind === 'container') {
    baseOptions.execContext = execContext;
  }
  if (config.envVars && Object.keys(config.envVars).length > 0) {
    baseOptions.env = config.envVars;
  }
  if (config.protectedEnvKeys && config.protectedEnvKeys.length > 0) {
    baseOptions.protectedEnvKeys = config.protectedEnvKeys;
  }
  if (systemPrompt !== undefined) baseOptions.systemPrompt = systemPrompt;
  if (node.maxBudgetUsd !== undefined) baseOptions.maxBudgetUsd = node.maxBudgetUsd;
  if (fallbackModel) baseOptions.fallbackModel = fallbackModel;
  if (node.output_format) {
    baseOptions.outputFormat = { type: 'json_schema', schema: node.output_format };
  }
  // The user's credentials reach only the provider they were delivered to.
  return withUserCredentials(baseOptions, config.providerCredentials?.[provider]);
}

/** Raw nodeConfig — the provider translates it internally. */
function buildNodeConfig(
  node: DagNode,
  workflowLevelOptions: ProviderResolutionContext['workflowLevelOptions'],
  caps: ProviderCapabilities,
  declaredEffort: EffortLevel | undefined,
  { agents }: NodeAiFields
): NodeConfig {
  return {
    nodeId: node.id,
    // `mcp` is set per attempt by `executeAgentNode`, which decides whether an
    // optional declaration reaches the provider.
    hooks: node.hooks,
    // Names only. `executeAgentNode` replaces this with the names still passed
    // after optional skills are withheld.
    ...(node.skills !== undefined
      ? { skills: node.skills.map(skill => skillDeclaration(skill).name) }
      : {}),
    plugins: node.plugins,
    agents,
    // Portable per-node Pi extension posture (#2133) — Pi provider reads it as
    // the highest-precedence override; ignored by other providers.
    pi: node.pi,
    allowed_tools: node.allowed_tools,
    denied_tools: node.denied_tools,
    // Dropped for a provider with no reasoning control, matching what the preset
    // path does in `applyPresetOptions`. `ignoredNodeFields` has already told
    // the author it will be ignored; writing it anyway would make `node_started`
    // report a depth that was never applied, and would leave declared and preset
    // effort behaving oppositely on the same provider.
    effort: caps.effortControl ? declaredEffort : undefined,
    sandbox: node.sandbox ?? workflowLevelOptions.sandbox,
    betas: node.betas ?? workflowLevelOptions.betas,
    settingSources: node.settingSources,
  };
}

async function warnIgnoredFields(
  ctx: Pick<ProviderResolutionContext, 'platform' | 'conversationId' | 'workflowRun'>,
  node: DagNode,
  provider: string,
  ignored: readonly string[]
): Promise<void> {
  const workflowRunId = ctx.workflowRun.id;
  getLog().warn(
    { nodeId: node.id, provider, unsupported: ignored },
    'dag.unsupported_capabilities'
  );
  const delivered = await safeSendMessage(
    ctx.platform,
    ctx.conversationId,
    `Warning: ${ignoredFieldsMessage(node.id, provider, ignored)}`,
    { workflowId: workflowRunId, nodeName: node.id }
  );
  if (!delivered) {
    getLog().error({ nodeId: node.id, workflowRunId }, 'dag.capability_warning_delivery_failed');
  }
}

/**
 * There is one effort channel now, so telemetry has one place to read (#2556).
 * `nodeConfig.effort` holds whatever will be applied — declared, or filled in from the
 * preset, or absent when the provider warned and dropped it.
 * `assistants.<provider>.modelReasoningEffort` from config.yaml never enters nodeConfig,
 * so it stays the fallback.
 *
 * Providers clamp a rung their SDK lacks (`ultra` → `max` on Claude/Pi); this reports the
 * declared rung rather than the clamped one, consistently across providers (#2395).
 */
function reportedEffort(
  nodeConfig: NodeConfig,
  assistantConfig: Record<string, unknown>
): EffortLevel | undefined {
  const assistantEffort = isEffortRung(assistantConfig.modelReasoningEffort)
    ? assistantConfig.modelReasoningEffort
    : undefined;
  return nodeConfig.effort ?? assistantEffort;
}

/**
 * Node fields that name a capability the node's provider must honour. Each is also the key
 * of the provider capability that honours it. Running the node without what it named
 * would produce output from a setup its author did not intend, so a mismatch fails
 * the run instead of warning like the other capability axes. An `mcp:` or skill
 * declared `optional: true` names no requirement; resolution records its absence.
 * `tools:` is honoured by the `nativeTools` capability and `maxBudgetUsd` by
 * `costControl`.
 *
 * `allowed_tools`/`denied_tools` and `agents:` are here for the same reason from the other
 * side: a provider that cannot apply a restriction or start a declared role would run the
 * node wider than its author wrote it, which #3568 rules out ("unsupported exact selection
 * fails before any spend, never silently broadens access").
 */
export const SCOPED_CAPABILITIES = [
  'mcp',
  'skills',
  'plugins',
  'nativeTools',
  'toolRestrictions',
  'agents',
  'costControl',
] as const;

export type ScopedCapability = (typeof SCOPED_CAPABILITIES)[number];

/**
 * The YAML fields that name each scoped capability, as an author writes them and as
 * `ignoredFieldsForNode` lists them, so {@link scopedCapabilityField} reports one
 * author-facing label per capability rather than the internal axis name.
 */
const SCOPED_CAPABILITY_FIELDS: Record<ScopedCapability, readonly string[]> = {
  mcp: ['mcp'],
  skills: ['skills'],
  plugins: ['plugins'],
  nativeTools: ['tools'],
  toolRestrictions: ['allowed_tools', 'denied_tools'],
  agents: ['agents'],
  costControl: ['maxBudgetUsd'],
};

/** The node field each scoped capability is named by, as one author-facing label. */
export function scopedCapabilityField(capability: ScopedCapability): string {
  return SCOPED_CAPABILITY_FIELDS[capability].join('/');
}

export function namesScopedCapability(node: DagNode, capability: ScopedCapability): boolean {
  // Only a kind that never invokes a provider with its own fields is exempt: nothing
  // spends there, and the loader already warned that the field is ignored. A `loop:`
  // ignores `mcp`/`skills`/`plugins`/`tools`/`agents` exactly as a gate does, but it
  // calls the provider on every iteration, so a required capability it names and drops
  // must still fail the run before the first one.
  if (providerInvocation(node).kind !== 'invokes') return false;
  switch (capability) {
    case 'mcp':
      return 'mcp' in node && mcpDeclaration(node.mcp)?.optional === false;
    // `skills: []`, an all-optional list, and `plugins: []` name nothing.
    case 'skills':
      return (
        'skills' in node &&
        (node.skills?.some(skill => skillDeclaration(skill).optional === false) ?? false)
      );
    case 'plugins':
      return 'plugins' in node && (node.plugins?.length ?? 0) > 0;
    case 'nativeTools':
      return 'tools' in node && node.tools !== undefined;
    case 'toolRestrictions':
      return node.allowed_tools !== undefined || node.denied_tools !== undefined;
    case 'agents':
      // A loop drops `agents:` from the node its own call runs, so the declaration the
      // loader recorded is what says the loop named a role.
      return node.agents !== undefined || droppedLoopAgents(node);
    case 'costControl':
      return node.maxBudgetUsd !== undefined;
  }
}

export function unsupportedScopedCapabilities(
  node: DagNode,
  caps: ProviderCapabilities
): ScopedCapability[] {
  return SCOPED_CAPABILITIES.filter(cap => namesScopedCapability(node, cap) && !caps[cap]);
}

export function scopedCapabilityMismatchMessage(
  mismatches: readonly ScopedCapabilityMismatch[]
): string {
  const list = mismatches
    .map(
      m =>
        `Node '${m.nodeId}' (provider '${m.provider}') names ${m.capabilities
          .map(capability => scopedCapabilityField(capability))
          .join(', ')}`
    )
    .join('; ');
  return (
    `${list}, but ${mismatches.length === 1 ? 'that provider cannot' : 'those providers cannot'} ` +
    'honour what the node names. Remove the field from the node or use a provider whose ' +
    'capability is true (see the provider capability matrix).'
  );
}
