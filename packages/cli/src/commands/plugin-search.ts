/**
 * `archon plugin search`: finds plugins in the marketplace's catalog. Only search reads the
 * catalog; add and update resolve from GitHub, so they work when archon.diy does not.
 */
import { UNVETTED_PLUGIN_NOTICE } from '@archon/plugin-manifest/catalog';
import {
  marketplacePlugins,
  matchingPlugins,
  type MarketplacePlugin,
} from '@archon/core/plugins/catalog';
import type { PluginEnvironment } from '@archon/core/plugins/common';
import { writeJsonLine } from '../utils/stdout';

export interface SearchOptions {
  json?: boolean;
  /** Only plugins of this kind, such as `provider`. */
  kind?: string;
}

/**
 * A publisher writes the description, and names what a problem quotes, and nobody reviews it. A
 * line break in it could print what reads as another result, marked official, and an escape code
 * could rewrite the terminal, so every run of such characters becomes one space.
 */
function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
}

/** A result: what `add` would need and who vouches for it, then the description and any problem. */
function resultLines(plugin: MarketplacePlugin): string[] {
  const { id, kind, official, archived, compatible, archon, description, problems = [] } = plugin;
  const notes = [
    official ? 'official' : 'unvetted',
    ...(archived ? ['archived'] : []),
    ...(compatible ? [] : [`needs Archon ${archon}`]),
    ...(problems.length > 0 ? ["its latest release can't be installed"] : []),
  ];
  // A problem quotes the publisher's own release and manifest.
  return [
    `${id}  ${kind}  ${notes.join(', ')}`,
    ...[description, ...problems].map(text => `  ${oneLine(text)}`),
  ];
}

export async function searchPlugins(
  query: readonly string[],
  env: PluginEnvironment,
  { json = false, kind }: SearchOptions = {}
): Promise<void> {
  const catalog = await marketplacePlugins(env);
  const kinds = [...new Set(catalog.plugins.map(plugin => plugin.kind))].sort();
  if (kind !== undefined && !kinds.includes(kind)) {
    throw new Error(`No plugin of kind '${kind}' is listed. Listed kinds: ${kinds.join(', ')}`);
  }
  const found = matchingPlugins(catalog.plugins, query.join(' ')).filter(
    plugin => kind === undefined || plugin.kind === kind
  );
  if (json) {
    await writeJsonLine({ generatedAt: catalog.generatedAt, plugins: found });
    return;
  }
  if (found.length === 0) {
    console.log('No plugin matches.');
    return;
  }
  for (const plugin of found) for (const line of resultLines(plugin)) console.log(line);
  console.log('\nInstall one with: archon plugin add <id>');
  if (found.some(plugin => !plugin.official)) {
    console.log(UNVETTED_PLUGIN_NOTICE);
  }
}
