/** Loads one configured source's plugin with its bindings, and refuses one its file does not fit. */
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  type DescribedBinding,
  type BindingProblem,
  type ConfiguredBinding,
  type ObservedLabelRead,
  type ObservedOpenedIssueRead,
  sourceBellsSchema,
  sourceBindingDescriptionSchema,
  sourceKeptHeadersSchema,
  type UnservedBinding,
  type WebhookSourcePlugin,
  type WebhookSourcePluginFactory,
} from '@archon/workflows/webhook-source-plugin';
import { problemsText } from './config-problems';
import type { EventSourceEntry } from './event-files';

/**
 * The source plugins this Archon carries, keyed by the `module` a source file names them
 * with: `archon:` and a name. The host supplies them because it owns the plugin packages,
 * which depend on core; each is imported only when a source names it. A compiled binary
 * carries them inside it and a source checkout imports them from source, so a bundled
 * plugin always matches the engine that loads it.
 */
export type BundledSourcePlugins = Readonly<
  Partial<Record<`archon:${string}`, () => Promise<unknown>>>
>;

/** Imports the module a source names: a bundled plugin, or a file by absolute path. */
export async function importSourceModule(
  module: string,
  bundled: BundledSourcePlugins
): Promise<unknown> {
  if (module.startsWith('archon:')) {
    const load = bundled[module as `archon:${string}`];
    if (load !== undefined) return load();
    const carried = Object.keys(bundled).join(', ') || 'none';
    throw new Error(`module: this Archon does not carry '${module}' (it carries: ${carried})`);
  }
  if (!isAbsolute(module))
    throw new Error("module: must be an absolute path or an 'archon:' plugin name");
  try {
    return await import(pathToFileURL(module).href);
  } catch (error) {
    throw new Error(`module: ${module} could not be loaded: ${problemsText(error)}`, {
      cause: error,
    });
  }
}

/**
 * All of a source file that its plugin is chosen and made with. `observe` is the engine's own
 * and is never handed to a plugin, so changing it cannot change what a plugin refuses.
 */
function pluginSource({ module, sourceInstanceId, config }: EventSourceEntry) {
  return { module, sourceInstanceId, config };
}

/** Tells whether a source file still gives its plugin what it gave before. */
export function pluginSourceDigest(source: EventSourceEntry): string {
  return createHash('sha256')
    .update(JSON.stringify(pluginSource(source)))
    .digest('hex');
}

/** A binding that cannot run, and why. */
export interface RefusedBinding {
  bindingId: string;
  problems: readonly BindingProblem[];
  /** Set when all it lacks is a source that observes. */
  needsObserve?: true;
}

/**
 * A source's plugin as it runs, with what it says of its bindings turned into the reads the
 * engine makes. All of it is fixed when the plugin loads, so a plugin cannot widen what it
 * reads from one pass to the next.
 */
export interface LoadedPlugin {
  plugin: WebhookSourcePlugin;
  /** What the plugin says of each binding it accepted; one it left out is not described. */
  descriptions: readonly DescribedBinding[];
  refused: readonly RefusedBinding[];
  labels: readonly ObservedLabelRead[];
  openedIssues: readonly ObservedOpenedIssueRead[];
  /** Every binding no observe read serves, with why. */
  unservedBindings: readonly UnservedBinding[];
  /** Set when the source's deliveries ring bells; see `WebhookSourcePlugin.bells`. */
  bells?: { readonly remoteAliases: Readonly<Record<string, string>> };
  /** Why it has none, when its plugin says; see `WebhookSourcePlugin.noBells`. */
  noBells?: string;
}

function isWebhookSourcePlugin(value: unknown): value is WebhookSourcePlugin {
  return (
    typeof value === 'object' &&
    value !== null &&
    'receive' in value &&
    typeof value.receive === 'function'
  );
}

/**
 * One configured source's plugin: its module imported and its factory run with `bindings`.
 * It throws, naming the field, when the source itself cannot load; a binding that cannot run
 * is in `refused` instead, whether the plugin refuses it or only a read would start it and the
 * source does not observe.
 */
export async function loadSourcePlugin(
  source: EventSourceEntry,
  bindings: readonly ConfiguredBinding[],
  options: { bundled: BundledSourcePlugins; observingOnly: boolean }
): Promise<LoadedPlugin> {
  const { module, ...handed } = pluginSource(source);
  const factory = (
    (await importSourceModule(module, options.bundled)) as {
      default?: unknown;
    }
  ).default;
  if (typeof factory !== 'function') throw new Error(`module: ${module} has no default factory`);
  const input: Parameters<WebhookSourcePluginFactory>[0] = {
    ...handed,
    bindings,
    ...(options.observingOnly && { observingOnly: true as const }),
  };
  let plugin: unknown;
  try {
    plugin = await (factory as (input: unknown) => unknown)(input);
  } catch (error) {
    throw new Error(problemsText(error, 'config'), { cause: error });
  }
  if (!isWebhookSourcePlugin(plugin)) throw new Error(`module: ${module} returned no receiver`);
  if (source.observe !== undefined && typeof plugin.observe !== 'function')
    throw new Error('observe: its plugin cannot observe');
  const loaded = loadedPlugin(plugin);
  if (source.observe !== undefined || loaded.bells === undefined) return loaded;
  const fix = `must observe as well: archon event source set ${source.sourceInstanceId} --every 180`;
  const read = loaded.descriptions.filter(({ reads }) => reads.length > 0);
  if (read.length === 0)
    throw new Error(`observe: its deliveries only say what to read, so it ${fix}`);
  return {
    ...loaded,
    refused: [
      ...loaded.refused,
      ...read.map(({ bindingId }) => ({
        bindingId,
        problems: [
          { path: 'binding', message: `a delivery only says what to read, so its source ${fix}` },
        ],
        needsObserve: true as const,
      })),
    ],
  };
}

const keptSchema = z.object({
  headers: sourceKeptHeadersSchema,
  map: z.custom(value => typeof value === 'function', 'Expected a function'),
});

function loadedPlugin(plugin: WebhookSourcePlugin): LoadedPlugin {
  const described = z.array(sourceBindingDescriptionSchema).safeParse(plugin.bindings ?? []);
  const bells = sourceBellsSchema.optional().safeParse(plugin.bells);
  const noBells = z.string().min(1).optional().safeParse(plugin.noBells);
  const kept = keptSchema.optional().safeParse(plugin.kept);
  if (!described.success || !bells.success || !noBells.success || !kept.success)
    throw new Error(
      `module: the plugin describes itself wrongly: ${[
        ...(described.success ? [] : [problemsText(described.error, 'bindings')]),
        ...(bells.success ? [] : [problemsText(bells.error, 'bells')]),
        ...(noBells.success ? [] : [problemsText(noBells.error, 'noBells')]),
        ...(kept.success ? [] : [problemsText(kept.error, 'kept')]),
      ].join('; ')}`
    );
  const descriptions = described.data.filter(
    (entry): entry is DescribedBinding => !('refused' in entry)
  );
  return {
    plugin,
    descriptions,
    refused: described.data.flatMap(entry =>
      'refused' in entry ? [{ bindingId: entry.bindingId, problems: entry.refused }] : []
    ),
    labels: descriptions.flatMap(({ bindingId, reads }) =>
      reads.flatMap(read => {
        if (read.kind !== 'label') return [];
        const { kind: _kind, ...label } = read;
        return [{ bindingId, ...label }];
      })
    ),
    openedIssues: descriptions.flatMap(({ bindingId, reads }) =>
      reads.flatMap(read => (read.kind === 'opened-issues' ? [{ bindingId, repo: read.repo }] : []))
    ),
    unservedBindings: descriptions.flatMap(({ bindingId, reads, unserved }) =>
      reads.length === 0 ? [{ bindingId, reason: unserved ?? 'its plugin names no read' }] : []
    ),
    ...(bells.data && { bells: bells.data }),
    ...(noBells.data && { noBells: noBells.data }),
  };
}
