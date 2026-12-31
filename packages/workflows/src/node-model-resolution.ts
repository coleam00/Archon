import { UserAiPrefsError } from './base-ai-profile';
import { getArchonConfigPath } from '@archon/paths/archon-paths';
import { isEffortRung, NoDefaultProviderError } from '@archon/provider-contract';
/**
 * Which provider and model a node will actually run on — and where each value came from.
 *
 * This is the resolution chain ALONE, extracted from `resolveNodeProviderAndModel`
 * (dag/provider-resolution.ts) so a dry run can report the same answer the executor will produce
 * (#1764). The executor's own function is `async` and takes a platform + conversation id
 * because it MESSAGES the user about capability mismatches; calling it from a dry run
 * would send chat messages for a run that never happens. Reimplementing the chain in
 * the dry run instead would guarantee drift, which turns a legibility feature into an
 * actively misleading one — so both callers go through here.
 *
 * Pure: no I/O, no messaging, no registry mutation.
 */
import {
  findModelRefPreset,
  isLiteralSpec,
  resolveInstallModel,
  resolveModelSpec,
  isTierName,
  selectModelRef,
} from './model-validation';
import type {
  ModelAliasPreset,
  WorkflowModelRef,
  ResolvedAiProfile,
  TierName,
} from './model-validation';
import type { DagNode, EffortLevel } from './schemas';
import { isWorkflowScoped, readComposedMeta } from './compiled-command';

/**
 * Where a resolved value came from, most specific first.
 *
 * `node` covers a value the node itself declares — which, after composition collapses a
 * workflow's config onto its own nodes (#1764), is also how a value declared by that
 * node's OWN workflow file arrives. `authoredIn` names that file, so a reader can tell
 * the two apart without the engine keeping a second resolution layer to do it.
 */
export type ResolutionOrigin =
  | 'node'
  | 'model ref'
  | 'workflow'
  | 'assistant config'
  | 'default assistant'
  | 'unset';

export interface NodeModelResolution {
  provider: string;
  model: string | undefined;
  /** Reasoning depth before any provider capability gate is applied. */
  effort: EffortLevel | undefined;
  /** Reasoning depth the AUTHOR declared (node or workflow), before any preset fills in. */
  declaredEffort: EffortLevel | undefined;
  /** Tier keyword when the effective model ref was one — drives `node_started` attribution. */
  tier: TierName | undefined;
  /** Set when the node's `model:` resolved through a tier or `@alias` preset. */
  preset: ModelAliasPreset | undefined;
  /** The tier or `@alias` ref `preset` came from, so a report can name the binding. */
  presetRef: string | undefined;
  providerOrigin: ResolutionOrigin;
  modelOrigin: ResolutionOrigin;
  effortOrigin: ResolutionOrigin;
  /** The workflow file this node was authored in, when it arrived through `include:`. */
  authoredIn: string | undefined;
  /**
   * The node names one provider while its `model:` ref resolves to another. The executor
   * warns the user and uses the resolved one; reported here so a dry run can too.
   */
  providerConflict?: { declared: string; resolved: string; modelRef: string };
}

/** The workflow-level fallbacks the executor threads alongside each node. */
export interface WorkflowModelScope {
  provider: string | undefined;
  model: string | undefined;
  preset: ModelAliasPreset | undefined;
  /** The tier or `@alias` ref `preset` came from. */
  presetRef: string | undefined;
  tier: TierName | undefined;
  /** Workflow-level `effort:`, still read as a per-node fallback. */
  effort: EffortLevel | undefined;
  /** Where the scope's own provider came from, so a node inheriting it can say. */
  providerOrigin: ResolutionOrigin;
  /** The workflow names one provider while its `model:` ref resolves to another. */
  providerConflict?: NodeModelResolution['providerConflict'];
}

/**
 * The warning for a `provider:` its `model:` ref overrides, as the run sends it and
 * `archon validate` reports it. `subject` is "Node 'x'" or "Workflow 'y'".
 */
export function providerConflictMessage(
  subject: string,
  conflict: NonNullable<NodeModelResolution['providerConflict']>
): string {
  return `${subject} sets provider '${conflict.declared}' but model '${conflict.modelRef}' resolves to provider '${conflict.resolved}' — using '${conflict.resolved}'.`;
}

/** The key a run reports one provider conflict under, so it warns once per conflict. */
export function providerConflictKey(
  conflict: NonNullable<NodeModelResolution['providerConflict']>
): string {
  return `${conflict.declared}|${conflict.resolved}|${conflict.modelRef}`;
}

// A workflow's own `provider:` and `model:` as written. Composition collapses both onto
// the workflow's nodes and removes them from the definition (#1764), so this is the only
// place a discovered workflow still says what its author declared at workflow level.
// It is provenance for reporting, never a resolution fallback: reading it as one would
// hand a parent's scope to an included block's nodes again.
const AUTHORED_WORKFLOW_MODEL = Symbol('archon.authored-workflow-model');

interface AuthoredWorkflowModel {
  provider?: string;
  model?: WorkflowModelRef;
}

interface WithAuthoredWorkflowModel {
  [AUTHORED_WORKFLOW_MODEL]?: AuthoredWorkflowModel;
}

export function attachAuthoredWorkflowModel(
  workflow: object,
  authored: AuthoredWorkflowModel
): void {
  (workflow as WithAuthoredWorkflowModel)[AUTHORED_WORKFLOW_MODEL] = authored;
}

/** What the author wrote at workflow level: the collapsed record, else the fields themselves. */
export function readAuthoredWorkflowModel(workflow: AuthoredWorkflowModel): AuthoredWorkflowModel {
  return (workflow as WithAuthoredWorkflowModel)[AUTHORED_WORKFLOW_MODEL] ?? workflow;
}

/**
 * The workflow-level `provider:` its `model:` ref overrides, judged on what the author
 * wrote. A ref this profile does not resolve has no conflict to report: the run fails
 * that ref where a node uses it.
 */
export function workflowProviderConflict(
  workflow: AuthoredWorkflowModel,
  aiProfile: ResolvedAiProfile | undefined
): NodeModelResolution['providerConflict'] {
  if (!aiProfile) return undefined;
  const { provider, model } = readAuthoredWorkflowModel(workflow);
  try {
    const modelRef = selectModelRef(model, aiProfile);
    if (!modelRef) return undefined;
    const preset = findModelRefPreset(aiProfile, modelRef);
    return preset ? providerConflict(provider, preset, modelRef).providerConflict : undefined;
  } catch (error) {
    // An unused workflow-level ref must not refuse the run; a node that uses it does.
    if (error instanceof UserAiPrefsError) return undefined;
    throw error;
  }
}

/**
 * Resolve one node's provider, model and reasoning depth.
 *
 * This is the one chain execution, dry run and run preflight share, including the two
 * conditions that are easy to get wrong: a workflow-level model applies only when the
 * node resolves to the workflow's own provider, and a workflow-level PRESET applies only
 * when the node declares no `model:` of its own. Both exist so a node that switches
 * provider never inherits the other provider's model string.
 */
export function resolveNodeModel(
  node: DagNode,
  scope: WorkflowModelScope,
  assistantModels: Readonly<Record<string, string | undefined>>,
  aiProfile?: ResolvedAiProfile
): NodeModelResolution {
  const resolved = resolveNodeModelScope(node, scope, assistantModels, aiProfile);
  if (resolved.provider === undefined) throw new NoDefaultProviderError(getArchonConfigPath());
  return { ...resolved, provider: resolved.provider };
}

export function resolveNodeModelScope(
  node: DagNode,
  scope: WorkflowModelScope,
  assistantModels: Readonly<Record<string, string | undefined>>,
  aiProfile?: ResolvedAiProfile
): Omit<NodeModelResolution, 'provider'> & { provider: string | undefined } {
  // A preference list collapses to the one ref it selects against this run's config.
  const nodeModel = selectModelRef(node.model, aiProfile);
  const declared: ProviderChoice = {
    provider: node.provider ?? scope.provider,
    providerOrigin: node.provider ? 'node' : scope.providerOrigin,
  };
  const fromNode = nodeModel
    ? nodeModelChoice(node, nodeModel, declared, aiProfile)
    : { ...declared, model: undefined, modelOrigin: 'unset' as const };
  const choice: ModelChoice =
    fromNode.model === undefined
      ? { ...fromNode, ...inheritedModel(fromNode.provider, scope, assistantModels, aiProfile) }
      : fromNode;

  // A node that names no model of its own and runs on the workflow's provider inherits
  // the workflow's preset and tier as well as its model.
  const inheritsWorkflowModel = !nodeModel && choice.provider === scope.provider;
  const inherited = !choice.preset && inheritsWorkflowModel;
  const preset = inherited ? scope.preset : choice.preset;
  const presetRef = inherited ? scope.presetRef : choice.presetRef;
  const { effort, declaredEffort, effortOrigin } = resolveEffort(node, scope, preset);
  return {
    provider: choice.provider,
    model: choice.model,
    effort,
    declaredEffort,
    tier: choice.tier ?? resolveTier(nodeModel, inheritsWorkflowModel, scope),
    preset,
    presetRef,
    providerOrigin: choice.providerOrigin,
    modelOrigin: choice.modelOrigin,
    effortOrigin,
    authoredIn: readComposedMeta(node)?.origin,
    ...(choice.providerConflict ? { providerConflict: choice.providerConflict } : {}),
  };
}

interface ProviderChoice {
  provider: string | undefined;
  providerOrigin: ResolutionOrigin;
}

interface ModelChoice extends ProviderChoice {
  model: string | undefined;
  modelOrigin: ResolutionOrigin;
  preset?: ModelAliasPreset;
  presetRef?: string;
  tier?: TierName;
  providerConflict?: NodeModelResolution['providerConflict'];
}

/** The node's own `model:`: a literal model, or a tier or `@alias` ref resolved to its preset. */
function nodeModelChoice(
  node: DagNode,
  nodeModel: string,
  declared: ProviderChoice,
  aiProfile: ResolvedAiProfile | undefined
): ModelChoice {
  if (!aiProfile) return { ...declared, model: nodeModel, modelOrigin: 'node' };
  const spec = resolveModelSpec(aiProfile, nodeModel);
  if (isLiteralSpec(spec)) return { ...declared, model: spec.literal, modelOrigin: 'node' };
  return modelRefChoice(node, nodeModel, spec);
}

/** A tier or `@alias` preset names the provider as well as the model, and wins over `provider:`. */
function modelRefChoice(node: DagNode, nodeModel: string, preset: ModelAliasPreset): ModelChoice {
  return {
    provider: preset.provider,
    providerOrigin: 'model ref',
    model: preset.model,
    modelOrigin: 'model ref',
    preset,
    presetRef: nodeModel,
    ...providerConflict(conflictingProvider(node), preset, nodeModel),
  };
}

/**
 * The `provider:` a node's model ref can conflict with: one the node wrote, or one its
 * workflow wrote together with the `model:` that overrides it (that workflow's own
 * conflict, carried on each of its nodes). A provider the collapse pushed under the
 * node's OWN model ref is no conflict: the author never wrote the two together.
 */
function conflictingProvider(node: DagNode): string | undefined {
  if (!isWorkflowScoped(node, 'provider')) return node.provider;
  return isWorkflowScoped(node, 'model') ? node.provider : undefined;
}

/** A declared `provider:` that the model ref's preset overrides, as a spreadable field. */
function providerConflict(
  declared: string | undefined,
  preset: ModelAliasPreset,
  modelRef: string
): Pick<NodeModelResolution, 'providerConflict'> {
  if (!declared || declared === preset.provider) return {};
  return { providerConflict: { declared, resolved: preset.provider, modelRef } };
}

/**
 * The model a node without one of its own inherits: the workflow's when the node runs on
 * the workflow's provider, else that provider's assistant config. Note the asymmetry: on
 * the workflow's own provider there is NO further fallback — the caller has already
 * folded the assistant default into `scope.model`.
 */
function inheritedModel(
  provider: string | undefined,
  scope: WorkflowModelScope,
  assistantModels: Readonly<Record<string, string | undefined>>,
  aiProfile: ResolvedAiProfile | undefined
): Partial<ModelChoice> & Pick<ModelChoice, 'model' | 'modelOrigin'> {
  if (provider === scope.provider) {
    return { model: scope.model, modelOrigin: scope.model !== undefined ? 'workflow' : 'unset' };
  }
  const install = installModelChoice(provider, assistantModels, aiProfile);
  return install ?? { model: undefined, modelOrigin: 'unset' };
}

/**
 * `assistants.<provider>.model` as the model of a node or workflow that sets none. A tier
 * or `@alias` there names its preset's provider too, as it does in chat.
 */
function installModelChoice(
  provider: string | undefined,
  assistantModels: Readonly<Record<string, string | undefined>>,
  aiProfile: ResolvedAiProfile | undefined
): (Partial<ModelChoice> & Pick<ModelChoice, 'model' | 'modelOrigin'>) | undefined {
  const model = provider === undefined ? undefined : assistantModels[provider];
  if (provider === undefined || model === undefined) return undefined;
  const resolved = aiProfile ? resolveInstallModel(aiProfile, provider, model) : undefined;
  if (!resolved?.preset) return { model, modelOrigin: 'assistant config' };
  return {
    provider: resolved.provider,
    providerOrigin: 'assistant config',
    model: resolved.model,
    modelOrigin: 'assistant config',
    preset: resolved.preset,
    presetRef: model,
    ...(isTierName(model) ? { tier: model } : {}),
  };
}

/**
 * What the author declared (node, then workflow), before a preset fills in and before the
 * provider's capability gate drops it — the executor threads exactly this value into both
 * `applyPresetOptions` and its capability check, so the two cannot disagree.
 */
function resolveEffort(
  node: DagNode,
  scope: WorkflowModelScope,
  preset: ModelAliasPreset | undefined
): Pick<NodeModelResolution, 'effort' | 'declaredEffort' | 'effortOrigin'> {
  const declaredEffort = node.effort ?? scope.effort;
  return {
    effort: declaredEffort ?? preset?.effort,
    declaredEffort,
    effortOrigin: effortOrigin(node, scope, preset),
  };
}

function effortOrigin(
  node: DagNode,
  scope: WorkflowModelScope,
  preset: ModelAliasPreset | undefined
): ResolutionOrigin {
  if (node.effort !== undefined) return 'node';
  if (scope.effort !== undefined) return 'workflow';
  if (preset?.effort !== undefined) return 'model ref';
  return 'unset';
}

function resolveTier(
  nodeModel: string | undefined,
  inheritsWorkflowModel: boolean,
  scope: WorkflowModelScope
): TierName | undefined {
  if (nodeModel) return isTierName(nodeModel) ? nodeModel : undefined;
  return inheritsWorkflowModel ? scope.tier : undefined;
}

/**
 * The scope a loop_group's body runs in: the group's resolved provider, model, preset and
 * tier, with everything else (the workflow-level effort) as the enclosing scope has it.
 * The executor builds a body's context from the same four values (`executeLoopGroupNode`).
 */
export function loopGroupBodyModelScope(
  scope: WorkflowModelScope,
  group: ReturnType<typeof resolveNodeModelScope>
): WorkflowModelScope {
  return {
    ...scope,
    provider: group.provider,
    model: group.model,
    preset: group.preset,
    presetRef: group.presetRef,
    tier: group.tier,
    providerOrigin: group.providerOrigin,
  };
}

/**
 * Derive the workflow-level fallbacks from a definition. `executor.ts` calls this and
 * layers its user-facing warning and the unknown-provider throw on top, exactly as
 * `resolveNodeProviderAndModel` wraps `resolveNodeModel` one level down — so a dry run
 * cannot report a different workflow-level scope than the run uses.
 *
 * After the #1764 collapse a discovered workflow carries no node-affecting fields, so
 * this normally reduces to `config.assistant` — but a programmatic caller can still hand
 * over an unexpanded definition, and the fallbacks have to behave the same for it. The
 * provider conflict alone reads the authored fields, which the collapse keeps aside.
 */
export function resolveWorkflowModelScope(
  workflow: { provider?: string; model?: WorkflowModelRef; effort?: EffortLevel },
  defaultAssistant: string | undefined,
  assistantModels: Readonly<Record<string, string | undefined>>,
  aiProfile?: ResolvedAiProfile
): WorkflowModelScope {
  const workflowModel = selectModelRef(workflow.model, aiProfile);
  const declared: ProviderChoice = {
    provider: workflow.provider ?? defaultAssistant,
    providerOrigin: workflow.provider
      ? 'workflow'
      : defaultAssistant === undefined
        ? 'unset'
        : 'default assistant',
  };
  const choice = workflowModel
    ? workflowModelChoice(workflowModel, declared, aiProfile)
    : { ...declared, ...installModelChoice(declared.provider, assistantModels, aiProfile) };
  const conflict = workflowProviderConflict(workflow, aiProfile);
  return {
    provider: choice.provider,
    model: choice.model,
    preset: choice.preset,
    presetRef: choice.presetRef,
    tier: workflowModel && isTierName(workflowModel) ? workflowModel : choice.tier,
    effort: workflow.effort,
    providerOrigin: choice.providerOrigin,
    ...(conflict ? { providerConflict: conflict } : {}),
  };
}

/** The workflow's own `model:`: a literal on the declared provider, or a ref's preset. */
function workflowModelChoice(
  workflowModel: string,
  declared: ProviderChoice,
  aiProfile: ResolvedAiProfile | undefined
): ProviderChoice & Partial<ModelChoice> {
  const spec = aiProfile ? resolveModelSpec(aiProfile, workflowModel) : { literal: workflowModel };
  if (isLiteralSpec(spec)) return { ...declared, model: spec.literal };
  return {
    provider: spec.provider,
    providerOrigin: 'model ref',
    model: spec.model,
    preset: spec,
    presetRef: workflowModel,
  };
}

/**
 * Per-provider default model from an install's `assistants:` block, in the shape the
 * resolver takes. Kept here beside its only consumers so the `as string | undefined`
 * narrowing of an untyped config value happens once.
 */
export function assistantModelDefaults(config: {
  assistants: Record<string, Record<string, unknown> | undefined>;
}): Record<string, string | undefined> {
  const models: Record<string, string | undefined> = {};
  for (const [provider, assistant] of Object.entries(config.assistants)) {
    const model = assistant?.model;
    if (typeof model === 'string') models[provider] = model;
  }
  return models;
}

/**
 * `assistants.<provider>.modelReasoningEffort`: the effort a node runs at when nothing else
 * sets one. Run preflight judges the same fallback the executor reports.
 */
export function assistantEffort(
  assistantConfig: Record<string, unknown> | undefined
): EffortLevel | undefined {
  const effort = assistantConfig?.modelReasoningEffort;
  return isEffortRung(effort) ? effort : undefined;
}
