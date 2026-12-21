import type { MergedConfig } from '@archon/core';
import type { ProviderModelCatalog } from '@archon/provider-contract';
import { providerRegistry } from '@archon/providers';
import {
  isTierName,
  resolveInstallModel,
  RunModelPresetValidationError,
  type ResolvedAiProfile,
} from '@archon/workflows/model-validation';
import { assistantEffort } from '@archon/workflows/run-preflight';
import { type EffortBinding, modelEffortIssue } from '@archon/workflows/run-model-efforts';
import type { EffortLevel } from '@archon/workflows/schemas/effort';
import type { CheckResult } from './doctor-check';

/** The listing that judges a stored binding: what a run outside any project spends. */
export type ListInstallModels = (provider: string) => Promise<ProviderModelCatalog>;

interface StoredEffort {
  binding: EffortBinding;
  provider: string;
  model: string;
  effort: EffortLevel;
}

/**
 * Judge every stored tier, alias and `assistants.<provider>.modelReasoningEffort` that sets
 * an effort the way run start does (`modelEffortIssue`), against the provider's listing for
 * the install's chosen credentials. Fails on a binding the listing proves its model does
 * not offer; warns when a listing could not be read.
 */
export async function checkModelEfforts(
  ai: { config: MergedConfig; aiProfile: ResolvedAiProfile } | undefined,
  listModels: ListInstallModels = listInstallModels
): Promise<CheckResult> {
  const result = (status: CheckResult['status'], message: string): CheckResult => ({
    label: 'Model efforts',
    status,
    message,
  });
  if (!ai) return result('skip', 'the AI profile did not resolve; see Workflow providers');
  const stored = storedEfforts(ai.config, ai.aiProfile);
  if (stored.length === 0) return result('skip', 'no tier, alias or default sets an effort');
  const listings = new Map<string, Promise<ProviderModelCatalog>>();
  const issues: string[] = [];
  const unread = new Map<string, string>();
  const unchecked = new Set<string>();
  for (const { binding, ...pairing } of stored) {
    const { provider } = pairing;
    if (!listings.has(provider)) listings.set(provider, readListing(listModels, provider));
    const catalog = await listings.get(provider);
    if (catalog?.state === 'failed') unread.set(provider, catalog.reason);
    if (catalog?.state === 'unsupported' || catalog?.state === 'not_connected')
      unchecked.add(provider);
    const issue = modelEffortIssue(providerRegistry, binding, pairing, catalog);
    // The message run start refuses with.
    if (issue) issues.push(new RunModelPresetValidationError(issue).message);
  }
  const notes = [
    ...[...unread].map(([provider, reason]) => `${provider}: could not list models: ${reason}`),
    ...(unchecked.size > 0 ? [`not checked (no listing): ${[...unchecked].join(', ')}`] : []),
  ];
  if (issues.length > 0) return result('fail', [...issues, ...notes].join('\n    '));
  if (unread.size > 0) return result('warn', notes.join('\n    '));
  return result('pass', [`${stored.length} effort setting(s) checked`, ...notes].join('\n    '));
}

async function readListing(
  listModels: ListInstallModels,
  provider: string
): Promise<ProviderModelCatalog> {
  try {
    return await listModels(provider);
  } catch (error) {
    return { state: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The tiers, aliases and assistant defaults that set an effort, with their model. */
function storedEfforts(config: MergedConfig, aiProfile: ResolvedAiProfile): StoredEffort[] {
  const stored: StoredEffort[] = [];
  for (const [name, preset] of Object.entries(aiProfile.aliases)) {
    if (preset.effort === undefined) continue;
    const binding: EffortBinding = isTierName(name)
      ? { kind: 'tier', name }
      : { kind: 'alias', name };
    stored.push({ binding, provider: preset.provider, model: preset.model, effort: preset.effort });
  }
  for (const [provider, assistant] of Object.entries(config.assistants)) {
    const effort = assistantEffort(assistant);
    const model = assistant?.model;
    if (effort === undefined || typeof model !== 'string') continue;
    let resolved: ReturnType<typeof resolveInstallModel>;
    try {
      resolved = resolveInstallModel(aiProfile, provider, model);
    } catch {
      continue; // An unresolved tier or alias here is reported by Workflow providers.
    }
    // A tier or alias here is judged as that binding above.
    if (resolved.preset) continue;
    stored.push({ binding: { kind: 'assistant-default', provider }, provider, model, effort });
  }
  return stored;
}

async function listInstallModels(provider: string): Promise<ProviderModelCatalog> {
  // Lazy: doctor does not pull the core graph for an unrelated check.
  const { installStoredCredentials, listRunModels } = await import(
    '@archon/core/services/provider-models'
  );
  const stored = await installStoredCredentials(provider);
  if ('failed' in stored) return { state: 'failed', reason: stored.failed };
  return listRunModels(provider, stored.credentials);
}
