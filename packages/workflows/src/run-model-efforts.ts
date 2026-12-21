/**
 * Run start's check that each AI node's model offers the effort the node sends. The
 * provider's model listing, for exactly the credential the run spends, is the only
 * evidence: a listing that names the model with reasoning levels that exclude the effort
 * refuses the run; anything less (no listing, an unlisted model, a model without levels)
 * lets it start as before. Doctor judges stored bindings through the same verdict.
 */
import {
  findListedModel,
  NoDefaultProviderError,
  offeredEffortLevels,
  requireProvider,
  type ExecutionContext,
  type ProviderModelCatalog,
  type ProviderRegistry,
} from '@archon/provider-contract';
import { createLogger } from '@archon/paths';
import { walkRunProviderNodes, type RunNodeScope } from './dag/capability-preflight';
import { UserAiPrefsError } from './base-ai-profile';
import type { WorkflowDeps } from './deps';
import type { EffortBinding } from './effort-binding';
import {
  InstallModelError,
  isTierName,
  resolveInstallModel,
  RunModelPresetValidationError,
  validEffortsForProvider,
  type ResolvedAiProfile,
  type RunModelPresetValidationIssue,
} from './model-validation';
import { assistantEffort, type NodeModelResolution } from './node-model-resolution';
import type { PreparedRunAiConfiguration } from './run-preflight';
import type { DagNode, EffortLevel, IncludeDirective } from './schemas';

export type { EffortBinding } from './effort-binding';

const log = createLogger('workflow.run-preflight');

/** A model and effort one of the run's AI nodes sends, and the setting that chose the effort. */
export interface RunModelEffort {
  provider: string;
  model: string;
  effort: EffortLevel;
  binding: EffortBinding;
}

/**
 * A provider whose model listing could not be read, so the run's efforts were not checked
 * against what its models offer. The run starts despite it.
 */
export interface ModelListingUnavailable {
  provider: string;
  reason: string;
}

/**
 * The issue when `catalog`, the provider's listing for the connection a run spends, proves
 * the model does not offer `effort`. A provider without reasoning control, a listing that
 * is not `models`, a model the listing does not name (a manual id), or a listed model that
 * reports no levels all answer undefined.
 */
export function modelEffortIssue(
  providers: ProviderRegistry,
  binding: EffortBinding,
  pairing: { provider: string; model: string; effort: EffortLevel },
  catalog: ProviderModelCatalog | undefined
): RunModelPresetValidationIssue | undefined {
  const ladder = validEffortsForProvider(providers, pairing.provider);
  if (ladder === null) return undefined;
  // Unlisted or level-less keeps the whole ladder, which holds every rung.
  const offered = offeredEffortLevels(ladder, findListedModel(catalog, pairing.model));
  if (offered.includes(pairing.effort)) return undefined;
  return { kind: 'effort-not-offered', binding, ...pairing, offered, field: 'effort' };
}

/** Every distinct model and effort the run's AI nodes send, with the setting behind it. */
export function collectRunModelEfforts(
  providers: ProviderRegistry,
  nodes: readonly (DagNode | IncludeDirective)[],
  run: RunNodeScope
): RunModelEffort[] {
  const efforts = new Map<string, RunModelEffort>();
  walkRunProviderNodes(providers, nodes, run, (node, resolution) => {
    const { provider, model } = resolution;
    // A provider without reasoning control sends no effort; a node without a model has
    // no listed model to judge against.
    if (model === undefined || !requireProvider(providers, provider).capabilities.effortControl)
      return;
    const chosen = chosenEffort(node, resolution, run.config.assistants);
    if (!chosen) return;
    const entry = { provider, model, ...chosen };
    efforts.set(JSON.stringify(entry), entry);
  });
  return [...efforts.values()];
}

/**
 * The effort a node sends and the setting it came from: its own or its workflow's, else the
 * one its model's tier or alias sets, else `assistants.<provider>.modelReasoningEffort`.
 */
function chosenEffort(
  node: DagNode,
  { effort, effortOrigin, presetRef, provider }: NodeModelResolution,
  assistants: Assistants
): Pick<RunModelEffort, 'effort' | 'binding'> | undefined {
  if (effort !== undefined && effortOrigin === 'node')
    return { effort, binding: { kind: 'node', nodeId: node.id } };
  if (effort !== undefined && effortOrigin === 'workflow')
    return { effort, binding: { kind: 'workflow' } };
  return presetOrDefaultEffort(provider, presetRef, effort, assistants);
}

type Assistants = RunNodeScope['config']['assistants'];

/**
 * The effort a model reached through `presetRef` sends: the preset's own, else the
 * provider's `assistants.<provider>.modelReasoningEffort`, as the executor reports it. Run
 * start and doctor's stored bindings both decide it here, so they cannot disagree.
 */
function presetOrDefaultEffort(
  provider: string,
  presetRef: string | undefined,
  presetEffort: EffortLevel | undefined,
  assistants: Assistants
): Pick<RunModelEffort, 'effort' | 'binding'> | undefined {
  if (presetEffort === undefined) {
    const fallback = assistantEffort(assistants[provider]);
    if (fallback === undefined) return undefined;
    return { effort: fallback, binding: { kind: 'assistant-default', provider } };
  }
  if (presetRef === undefined) return undefined;
  const binding: EffortBinding = isTierName(presetRef)
    ? { kind: 'tier', name: presetRef }
    : { kind: 'alias', name: presetRef };
  return { effort: presetEffort, binding };
}

/**
 * The models and efforts the install's stored settings send, whatever workflow runs on them:
 * each tier and alias, and each `assistants.<provider>.model`, with the effort run start
 * would pair it with. An `assistants.<provider>.model` that does not resolve (a tier or alias
 * the profile cannot resolve, a tier with no default provider to fall back on, or user
 * preferences that cannot be read) is left out: that is a config fault, and validation and
 * doctor's Workflow providers report it. Any other error is unexpected and is thrown.
 */
export function storedModelEfforts(
  providers: ProviderRegistry,
  aiProfile: ResolvedAiProfile,
  assistants: Assistants
): RunModelEffort[] {
  const efforts = new Map<string, RunModelEffort>();
  const add = (provider: string, model: string, presetRef?: string, effort?: EffortLevel) => {
    if (validEffortsForProvider(providers, provider) === null) return;
    const chosen = presetOrDefaultEffort(provider, presetRef, effort, assistants);
    if (!chosen) return;
    const entry = { provider, model, ...chosen };
    efforts.set(JSON.stringify(entry), entry);
  };
  for (const [name, preset] of Object.entries(aiProfile.aliases))
    add(preset.provider, preset.model, name, preset.effort);
  for (const [provider, assistant] of Object.entries(assistants)) {
    const model = assistant?.model;
    if (typeof model !== 'string') continue;
    let resolved: ReturnType<typeof resolveInstallModel>;
    try {
      resolved = resolveInstallModel(aiProfile, provider, model);
    } catch (error) {
      if (
        error instanceof InstallModelError ||
        error instanceof NoDefaultProviderError ||
        error instanceof UserAiPrefsError
      )
        continue;
      throw error;
    }
    add(resolved.provider, resolved.model, resolved.preset && model, resolved.preset?.effort);
  }
  return [...efforts.values()];
}

/**
 * Refuses the run on the first model and effort its provider's listing, for exactly the
 * stored credentials this execution spends (none: its native login), proves unsupported.
 * Returns the listings that failed or found no connection, which the run records.
 */
export async function assertRunModelEfforts(
  deps: Pick<WorkflowDeps, 'providers' | 'listRunModels'>,
  prepared: Pick<PreparedRunAiConfiguration, 'modelEfforts' | 'credentialSources'>,
  context: { cwd: string; execContext?: ExecutionContext } | 'pending-container'
): Promise<ModelListingUnavailable[]> {
  const list = deps.listRunModels;
  // Before the container exists its native login is unknown; the in-container check judges.
  if (!list || context === 'pending-container') return [];
  const unavailable: ModelListingUnavailable[] = [];
  for (const provider of new Set(prepared.modelEfforts.map(entry => entry.provider))) {
    const credentials = spentCredentials(prepared.credentialSources, provider);
    // The host lists with the host's login, which a container does not share.
    if (credentials.length === 0 && context.execContext?.kind === 'container') continue;
    const catalog = await readRunModels(list, provider, credentials);
    const note = unavailableListing(provider, catalog);
    if (note) unavailable.push(note);
    refuseUnoffered(deps.providers, prepared.modelEfforts, provider, catalog);
  }
  return unavailable;
}

/** Throws the first of `provider`'s efforts its listing proves the model does not offer. */
function refuseUnoffered(
  providers: ProviderRegistry,
  efforts: readonly RunModelEffort[],
  provider: string,
  catalog: ProviderModelCatalog
): void {
  for (const { binding, ...pairing } of efforts) {
    if (pairing.provider !== provider) continue;
    const issue = modelEffortIssue(providers, binding, pairing, catalog);
    if (issue) throw new RunModelPresetValidationError(issue);
  }
}

/** The stored credentials `provider` spends in this execution, by name. */
function spentCredentials(
  sources: PreparedRunAiConfiguration['credentialSources'],
  provider: string
): { vendor: string; name: string }[] {
  return sources.flatMap(source =>
    source.provider === provider && source.source === 'archon'
      ? [{ vendor: source.vendor, name: source.name }]
      : []
  );
}

/** The host's listing; a throw is a failed listing, which never refuses the run. */
async function readRunModels(
  list: NonNullable<WorkflowDeps['listRunModels']>,
  provider: string,
  credentials: readonly { vendor: string; name: string }[]
): Promise<ProviderModelCatalog> {
  try {
    return await list(provider, credentials);
  } catch (error) {
    log.warn({ err: error as Error, provider }, 'workflow.model_listing_failed');
    return { state: 'failed', reason: 'the model lookup failed unexpectedly' };
  }
}

/**
 * The note a listing that judged nothing leaves. A provider that cannot list (`unsupported`)
 * leaves none: it has no check to be inconclusive about.
 */
function unavailableListing(
  provider: string,
  catalog: ProviderModelCatalog
): ModelListingUnavailable | undefined {
  if (catalog.state === 'unsupported')
    log.debug({ provider }, 'workflow.model_effort_check_unsupported');
  const reason = listingUnavailableReason(catalog);
  if (reason === undefined) return undefined;
  log.warn({ provider, reason }, 'workflow.model_effort_check_inconclusive');
  return { provider, reason };
}

/**
 * Why a listing that could have judged efforts did not: it failed, or found no connection.
 * A provider that cannot list at all (`unsupported`) and a listing with models have none.
 */
export function listingUnavailableReason(catalog: ProviderModelCatalog): string | undefined {
  if (catalog.state === 'failed') return catalog.reason;
  if (catalog.state === 'not_connected')
    return 'the provider found no connection to list models with';
  return undefined;
}
