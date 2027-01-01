/**
 * The marketplace's plugins, judged for this Archon, for `archon plugin search` and the
 * console. Install and update never read the catalog: they resolve from GitHub, so they work
 * when archon.diy does not.
 */
import {
  PLUGIN_CATALOG_URL,
  pluginCatalogSchema,
  type CatalogPlugin,
  type PluginCatalog,
} from '@archon/plugin-manifest/catalog';
import { acceptsArchon } from '@archon/plugin-manifest/release';
import { readSiteJson } from '../utils/site-json';
import type { PluginEnvironment } from './common';

export { pluginCatalogSchema, UNVETTED_PLUGIN_NOTICE } from '@archon/plugin-manifest/catalog';

async function fetchCatalog(url: string): Promise<PluginCatalog> {
  try {
    return await readSiteJson('the plugin catalog', url, pluginCatalogSchema);
  } catch (error) {
    throw new Error(
      `${(error as Error).message}. archon plugin add <owner/repo[/path]> works without it.`,
      { cause: error }
    );
  }
}

/** Official plugins first, then the most recently updated. */
function byRelevance(a: CatalogPlugin, b: CatalogPlugin): number {
  return Number(b.official) - Number(a.official) || b.pushedAt.localeCompare(a.pushedAt);
}

export interface MarketplacePlugin extends CatalogPlugin {
  /** Whether its manifest accepts this Archon. */
  compatible: boolean;
  installCommand: string;
}

export interface Marketplace {
  generatedAt: string;
  plugins: MarketplacePlugin[];
}

/** The plugins that have every word of `search` in their id, name, kind or description. */
export function matchingPlugins(
  plugins: readonly MarketplacePlugin[],
  search: string
): MarketplacePlugin[] {
  const words = search.toLowerCase().split(/\s+/);
  return plugins.filter(({ id, name, kind, description }) => {
    const text = [id, name, kind, description].join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  });
}

/** Every listed plugin, in the order a search shows them, and when the catalog was made. */
export async function marketplacePlugins(env: PluginEnvironment): Promise<Marketplace> {
  const { generatedAt, plugins } = await fetchCatalog(env.catalogUrl ?? PLUGIN_CATALOG_URL);
  return {
    generatedAt,
    plugins: [...plugins].sort(byRelevance).map(plugin => ({
      ...plugin,
      compatible: acceptsArchon(plugin.archon, env.archonVersion),
      installCommand: `archon plugin add ${plugin.id}`,
    })),
  };
}
