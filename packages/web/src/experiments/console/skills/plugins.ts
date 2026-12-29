import { requestJson } from '../lib/http';
import type { components } from '@/lib/api.generated';

export type InstalledPlugins = components['schemas']['InstalledPlugins'];
export type PluginMarketplace = components['schemas']['PluginMarketplace'];

/** The installed plugins. `updates` has the server ask GitHub, which can take seconds. */
export function listPlugins({
  updates = false,
}: {
  updates?: boolean;
} = {}): Promise<InstalledPlugins> {
  return requestJson('/api/plugins', 'get', { query: updates ? { updates: 'true' } : {} });
}

/** The plugins archon.diy lists, each judged for the server's Archon, by the CLI's search. */
export function listMarketplace(search = ''): Promise<PluginMarketplace> {
  return requestJson('/api/plugins/marketplace', 'get', { query: search ? { search } : {} });
}
