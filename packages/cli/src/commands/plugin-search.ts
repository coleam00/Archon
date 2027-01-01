/**
 * `archon plugin search`: finds plugins in the marketplace's catalog. Only search reads the
 * catalog; add and update resolve from GitHub, so they work when archon.diy does not.
 */
import { UNVETTED_PLUGIN_NOTICE } from '@archon/plugin-manifest/catalog';
import { marketplacePlugins, matchingPlugins } from '@archon/core/plugins/catalog';
import type { PluginEnvironment } from '@archon/core/plugins/common';
import { writeJsonLine } from '../utils/stdout';

export interface SearchOptions {
  json?: boolean;
  /** Only plugins of this kind, such as `provider`. */
  kind?: string;
}

/**
 * A publisher writes the description, and names what a problem quotes, and nobody reviews it. A line break in it could print
 * what reads as another result, marked official, and an escape code could rewrite the
 * terminal, so every run of such characters becomes one space.
 */
function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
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
  for (const plugin of found) {
    const notes = [
      plugin.official ? 'official' : 'unvetted',
      ...(plugin.archived ? ['archived'] : []),
      ...(plugin.compatible ? [] : [`needs Archon ${plugin.archon}`]),
      ...(plugin.problems?.length ? ["can't be installed"] : []),
    ];
    console.log(
      `${plugin.id}  ${plugin.kind}  ${notes.join(', ')}\n  ${oneLine(plugin.description)}`
    );
    // A problem quotes the publisher's own release and manifest.
    for (const problem of plugin.problems ?? []) console.log(`  ${oneLine(problem)}`);
  }
  console.log('\nInstall one with: archon plugin add <id>');
  if (found.some(plugin => !plugin.official)) {
    console.log(UNVETTED_PLUGIN_NOTICE);
  }
}
