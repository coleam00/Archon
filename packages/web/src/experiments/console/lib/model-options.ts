import type { AgentCredentials, ProviderInfo, ProviderModelCatalog } from '../skills';

export type CatalogModel = Extract<ProviderModelCatalog, { status: 'ready' }>['models'][number];

export type EffortOption = NonNullable<ProviderInfo['effortLevels']>[number];

/** Pi parses a backend and model at the first slash. Later slashes belong to the model ID. */
export function catalogModelId(agentId: string, value: string): string {
  const id = value.trim();
  if (agentId !== 'pi') return id;
  const slash = id.indexOf('/');
  return slash < 0 ? id : `${id.slice(0, slash).trimEnd()}/${id.slice(slash + 1).trimStart()}`;
}

/** Narrow the provider's effort vocabulary only when the current model reports its own. */
export function effortOptionsForAgent(
  agentId: string,
  providers: readonly Pick<ProviderInfo, 'id' | 'effortLevels'>[],
  modelLevels?: readonly EffortOption[]
): readonly EffortOption[] | null {
  const levels = providers.find(p => p.id === agentId)?.effortLevels;
  if (levels === undefined) return null;
  return modelLevels === undefined ? levels : levels.filter(level => modelLevels.includes(level));
}

export function normalizeEffortForAgent(
  agentId: string,
  effort: string,
  providers: readonly Pick<ProviderInfo, 'id' | 'effortLevels'>[]
): EffortOption | '' {
  return effortOptionsForAgent(agentId, providers)?.find(level => level === effort) ?? '';
}

/** Pi lists a SDK catalog. The connection matrix can filter backends, not model entitlements. */
export function usablePiBackends(
  agents: AgentCredentials[] | undefined
): ReadonlySet<string> | null {
  const credentials = agents?.find(a => a.id === 'pi')?.credentials;
  if (credentials === undefined || credentials.length === 0) return null;
  return new Set(
    credentials.filter(credential => credential.usable).map(credential => credential.vendor)
  );
}

export function modelDetailsHint(details: NonNullable<CatalogModel['details']>): string {
  return `$${details.cost.input}/M in · $${details.cost.output}/M out${details.reasoning ? ' · reasoning' : ''} · ${Math.round(details.contextWindow / 1000)}k ctx`;
}

export function catalogModelOptions(
  agentId: string,
  models: readonly CatalogModel[],
  query: string,
  limit: number,
  backends: ReadonlySet<string> | null = null
): { options: CatalogModel[]; more: number; hiddenByFilter: number } {
  const text = query.trim().toLowerCase();
  const idQuery = catalogModelId(agentId, query).toLowerCase();
  const matches = models.filter(model => {
    const id = model.id.toLowerCase();
    return id.includes(text) || id.includes(idQuery) || model.label?.toLowerCase().includes(text);
  });
  const visible =
    backends === null
      ? matches
      : matches.filter(
          model => model.details === undefined || backends.has(model.details.provider)
        );
  return {
    options: visible.slice(0, limit),
    more: Math.max(0, visible.length - limit),
    hiddenByFilter: matches.length - visible.length,
  };
}

export function piDisconnectedBackendHint(
  value: string,
  agents: AgentCredentials[] | undefined
): string | null {
  const slash = value.indexOf('/');
  if (slash <= 0) return null;
  const backend = value.slice(0, slash);
  const credential = agents
    ?.find(agent => agent.id === 'pi')
    ?.credentials.find(candidate => candidate.vendor === backend);
  if (!credential || credential.usable) return null;
  return `Connect ${credential.displayName} in Settings → Agents to use this model.`;
}
