/** Loads one configured source's plugin, and refuses one its entry does not fit. */
import { createLogger } from '@archon/paths';
import type {
  WebhookSourcePlugin,
  WebhookSourcePluginFactory,
} from '@archon/workflows/webhook-source-plugin';
import { configProblems } from './declared-reads';
import {
  type BundledSourcePlugins,
  type SourceEntry,
  sourceModuleImport,
} from './source-config-file';

const log = createLogger('webhook-sources');

function isWebhookSourcePlugin(value: unknown): value is WebhookSourcePlugin {
  return (
    typeof value === 'object' &&
    value !== null &&
    'receive' in value &&
    typeof value.receive === 'function'
  );
}

/** How a host loads its sources; see `loadWebhookSourceEntries`. */
export interface SourceHostOptions {
  observingOnly?: boolean;
  bundled?: BundledSourcePlugins;
}

/** One configured source's plugin: its module imported and its factory run. */
export async function loadSourcePlugin(
  source: SourceEntry,
  options: SourceHostOptions
): Promise<WebhookSourcePlugin> {
  const { sourceInstanceId } = source;
  const importModule = sourceModuleImport(source, options.bundled ?? {});
  let loaded: unknown;
  try {
    loaded = await importModule();
  } catch (error) {
    log.error(
      { err: error as Error, sourceInstanceId, stage: 'import' },
      'webhook_source_load_failed'
    );
    throw new Error(
      `Webhook source '${sourceInstanceId}' could not be loaded: ${configProblems(error)}`,
      { cause: error }
    );
  }
  const factory = (loaded as { default?: unknown }).default;
  if (typeof factory !== 'function')
    throw new Error(`Webhook source module for '${sourceInstanceId}' has no default factory`);
  let plugin: unknown;
  try {
    plugin = await (factory as (input: Parameters<WebhookSourcePluginFactory>[0]) => unknown)({
      sourceInstanceId,
      config: source.config,
      ...(options.observingOnly && { observingOnly: true as const }),
    });
  } catch (error) {
    log.error(
      { err: error as Error, sourceInstanceId, stage: 'factory' },
      'webhook_source_load_failed'
    );
    throw new Error(
      `Webhook source '${sourceInstanceId}' factory failed: ${configProblems(error)}`,
      { cause: error }
    );
  }
  if (!isWebhookSourcePlugin(plugin))
    throw new Error(`Webhook source module for '${sourceInstanceId}' returned no receiver`);
  if (source.observe !== undefined && typeof plugin.observe !== 'function')
    throw new Error(
      `Webhook source '${sourceInstanceId}' declares observe, but its plugin cannot observe waits`
    );
  if (source.observe === undefined && plugin.bells !== undefined)
    throw new Error(
      `Webhook source '${sourceInstanceId}' receives deliveries that only say what to read. Add "observe": {"everySeconds": 180} to its entry in the sources file.`
    );
  return plugin;
}
