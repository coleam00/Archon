/**
 * `archon plugin search`: finds plugins in the marketplace's catalog. Only search reads the
 * catalog; add and update resolve from GitHub, so they work when archon.diy does not.
 */
import { describeIssues } from '@archon/plugin-manifest';
import {
  PLUGIN_CATALOG_URL,
  UNVETTED_PLUGIN_NOTICE,
  pluginCatalogSchema,
  type CatalogPlugin,
  type PluginCatalog,
} from '@archon/plugin-manifest/catalog';
import { acceptsArchon } from '@archon/plugin-manifest/release';
import type { PluginEnvironment } from './plugin-common';
import { writeJsonLine } from '../utils/stdout';

const FETCH_TIMEOUT_MS = 15_000;

export interface SearchOptions {
  json?: boolean;
  /** Only plugins of this kind, such as `provider`. */
  kind?: string;
}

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

/** Every word appears somewhere in the plugin's id, name, kind or description. */
function matches(plugin: CatalogPlugin, words: readonly string[]): boolean {
  const text = [plugin.id, plugin.name, plugin.kind, plugin.description].join(' ').toLowerCase();
  return words.every(word => text.includes(word));
}

/**
 * A publisher writes the description and nobody reviews it. A line break in it could print
 * what reads as another result, marked official, and an escape code could rewrite the
 * terminal, so every run of such characters becomes one space.
 */
function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
}

/** Official plugins first, then the most recently updated. */
function byRelevance(a: CatalogPlugin, b: CatalogPlugin): number {
  return Number(b.official) - Number(a.official) || b.pushedAt.localeCompare(a.pushedAt);
}

export async function searchPlugins(
  query: readonly string[],
  env: PluginEnvironment,
  { json = false, kind }: SearchOptions = {}
): Promise<void> {
  const catalog = await fetchCatalog(env.catalogUrl ?? PLUGIN_CATALOG_URL);
  const kinds = [...new Set(catalog.plugins.map(plugin => plugin.kind))].sort();
  if (kind !== undefined && !kinds.includes(kind)) {
    throw new Error(`No plugin of kind '${kind}' is listed. Listed kinds: ${kinds.join(', ')}`);
  }
  const words = query.flatMap(part => part.toLowerCase().split(/\s+/)).filter(Boolean);
  const found = catalog.plugins
    .filter(plugin => (kind === undefined || plugin.kind === kind) && matches(plugin, words))
    .sort(byRelevance)
    .map(plugin => ({
      ...plugin,
      compatible: acceptsArchon(plugin.archon, env.archonVersion),
      installCommand: `archon plugin add ${plugin.id}`,
    }));
  if (json) {
    await writeJsonLine({ generatedAt: catalog.generatedAt, plugins: found });
    return;
  }
  if (found.length === 0) {
    console.log('No plugin matches.');
    return;
  }
  for (const plugin of found) {
    const notes = [
      plugin.official ? 'official' : 'unvetted',
      ...(plugin.archived ? ['archived'] : []),
      ...(plugin.compatible ? [] : [`needs Archon ${plugin.archon}`]),
    ];
    console.log(
      `${plugin.id}  ${plugin.kind}  ${notes.join(', ')}\n  ${oneLine(plugin.description)}`
    );
  }
  console.log('\nInstall one with: archon plugin add <id>');
  if (found.some(plugin => !plugin.official)) {
    console.log(UNVETTED_PLUGIN_NOTICE);
  }
}
