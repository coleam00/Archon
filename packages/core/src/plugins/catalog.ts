/**
 * The marketplace's plugins, judged for this Archon, for `archon plugin search` and the
 * console. Install and update never read the catalog: they resolve from GitHub, so they work
 * when archon.diy does not.
 */
import { describeIssues } from '@archon/plugin-manifest';
import {
  PLUGIN_CATALOG_URL,
  pluginCatalogSchema,
  type CatalogPlugin,
  type PluginCatalog,
} from '@archon/plugin-manifest/catalog';
import { acceptsArchon } from '@archon/plugin-manifest/release';
import type { PluginEnvironment } from './common';

const FETCH_TIMEOUT_MS = 15_000;

async function fetchCatalog(url: string): Promise<PluginCatalog> {
  let body: unknown;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    body = await response.json();
  } catch (error) {
    throw new Error(
      `Could not read the plugin catalog ${url}: ${(error as Error).message}. ` +
        'archon plugin add <owner/repo[/path]> works without it.',
      { cause: error }
    );
  }
  const parsed = pluginCatalogSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(
      `This Archon cannot read the plugin catalog ${url}: ${describeIssues(parsed.error)}`
    );
  }
  return parsed.data;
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

/** Every listed plugin, in the order a search shows them, and when the catalog was made. */
export async function marketplacePlugins(
  env: PluginEnvironment
): Promise<{ generatedAt: string; plugins: MarketplacePlugin[] }> {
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
