import { requestJson } from '../lib/http';
import type { components } from '@/lib/api.generated';

export type InstalledPlugins = components['schemas']['InstalledPlugins'];
export type PluginMarketplace = components['schemas']['PluginMarketplace'];

export type PluginChange = components['schemas']['PluginChangeInput']['change'];
export type PluginChanged = components['schemas']['PluginChangeResult'];

/**
 * Add, update or remove a plugin on the server's machine, as `archon plugin` does; an add or
 * update downloads and runs its publisher's code. Rejects with why it was refused.
 */
export function changePlugin(change: PluginChange, plugin: string): Promise<PluginChanged> {
  return requestJson('/api/plugins', 'post', { body: { change, plugin } });
}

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
