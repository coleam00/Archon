import type { MergedConfig } from '@archon/core';
import type { ProviderModelCatalog } from '@archon/provider-contract';
import { providerRegistry } from '@archon/providers';
import type { ResolvedAiProfile } from '@archon/workflows/model-validation';
import {
  effortNotOfferedFix,
  effortNotOfferedMessage,
  type EffortNotOfferedIssue,
} from '@archon/workflows/effort-binding';
import {
  listingUnavailableReason,
  modelEffortIssue,
  storedModelEfforts,
} from '@archon/workflows/run-model-efforts';
import { problemOf, resultsOf, type CheckResult, type Problem } from './doctor-check';

/** The listing that judges a stored binding: what a run outside any project spends. */
export type ListInstallModels = (provider: string) => Promise<ProviderModelCatalog | Problem>;

/**
 * Judge every model and effort the stored tiers, aliases and `assistants:` defaults send
 * (`storedModelEfforts`, the pairing run start makes) with run start's verdict
 * (`modelEffortIssue`), against the provider's listing for the install's chosen
 * credentials. Fails on a pairing the listing proves unsupported; warns when a listing
 * failed or found no connection, as run start records it; names providers that cannot list
 * their models as not checked, and counts only what a listing judged.
 */
export async function checkModelEfforts(
  ai: { config: MergedConfig; aiProfile: ResolvedAiProfile } | undefined,
  listModels: ListInstallModels = listInstallModels
): Promise<CheckResult> {
  const result = resultsOf('Model efforts');
  if (!ai) return result.skip('the AI profile did not resolve; see Workflow providers', []);
  const stored = storedModelEfforts(providerRegistry, ai.aiProfile, ai.config.assistants);
  if (stored.length === 0) return result.skip('no tier, alias or default sets an effort', []);
  const { issues, unread, unlisted, judged } = await judge(stored, listModels);
  const notes = [
    ...[...unread].map(([provider, { message }]) => `${provider}: not checked: ${message}`),
    ...(unlisted.size > 0
      ? [`not checked (the provider cannot list its models): ${[...unlisted].join(', ')}`]
      : []),
  ];
  const unreadFixes = [...unread.values()].flatMap(({ fixes }) => fixes);
  if (issues.length > 0)
    return result.fail([...issues.map(effortNotOfferedMessage), ...notes].join('\n    '), [
      ...issues.map(effortNotOfferedFix),
      ...unreadFixes,
    ]);
  if (unread.size > 0) return result.warn(notes.join('\n    '), unreadFixes);
  if (judged === 0) return result.skip(notes.join('\n    '), []);
  return result.pass([`${judged} effort setting(s) checked`, ...notes].join('\n    '));
}

/** Each stored pairing against its provider's listing, read once per provider. */
async function judge(
  stored: ReturnType<typeof storedModelEfforts>,
  listModels: ListInstallModels
): Promise<{
  issues: EffortNotOfferedIssue[];
  unread: Map<string, Problem>;
  unlisted: Set<string>;
  judged: number;
}> {
  const listings = new Map<string, Promise<ProviderModelCatalog | Problem>>();
  const issues: EffortNotOfferedIssue[] = [];
  const unread = new Map<string, Problem>();
  const unlisted = new Set<string>();
  let judged = 0;
  for (const { binding, ...pairing } of stored) {
    const { provider } = pairing;
    if (!listings.has(provider)) listings.set(provider, readListing(listModels, provider));
    const catalog = await listings.get(provider);
    if (!catalog) continue;
    if ('message' in catalog) {
      unread.set(provider, catalog);
      continue;
    }
    const reason = listingUnavailableReason(catalog);
    if (reason !== undefined) unread.set(provider, { message: reason, fixes: [] });
    if (catalog.state === 'unsupported') unlisted.add(provider);
    if (catalog.state !== 'models') continue;
    judged++;
    const issue = modelEffortIssue(providerRegistry, binding, pairing, catalog);
    if (issue) issues.push(issue);
  }
  return { issues, unread, unlisted, judged };
}

async function readListing(
  listModels: ListInstallModels,
  provider: string
): Promise<ProviderModelCatalog | Problem> {
  try {
    return await listModels(provider);
  } catch (error) {
    return problemOf(error);
  }
}

async function listInstallModels(provider: string): Promise<ProviderModelCatalog | Problem> {
  // Lazy: doctor does not pull the core graph for an unrelated check.
  const { installStoredCredentials, listModelsForConnection, runConnection } = await import(
    '@archon/core/services/provider-models'
  );
  const stored = await installStoredCredentials(provider);
  if ('failed' in stored) return { message: stored.failed, fixes: stored.fixes };
  // Doctor waits for the whole lookup; only run start caps its wait (`listRunModels`).
  return listModelsForConnection(provider, runConnection(stored.credentials));
}
