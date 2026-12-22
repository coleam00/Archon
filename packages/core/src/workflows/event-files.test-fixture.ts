/** Owned event files for tests: written as `archon event` writes them, into a scratch directory. */
import type { ConfiguredBinding } from '@archon/workflows/webhook-source-plugin';
import {
  eventFileIds,
  type EventSourceEntry,
  getEventsPath,
  newEventFilePath,
  placeEventFile,
  readEventFiles,
} from './event-files';
import { createEventSet, type EventSetHost } from './event-set';
import type { EventWatcherRecorder } from './event-watchers';
import type { BundledSourcePlugins } from './load-source-plugin';
import {
  createWebhookSourceHost,
  type WebhookSourceHostDependencies,
  type WebhookSourcePluginHost,
} from './source-plugins';

export interface TestSource extends Omit<EventSourceEntry, 'version' | 'config'> {
  config: unknown;
  bindings?: readonly ConfiguredBinding[];
}

/**
 * Writes each source and its bindings as owned files, over the file that already has the id;
 * returns the binding files, by id.
 */
export async function writeEventFiles(
  sources: readonly TestSource[],
  directory = getEventsPath()
): Promise<Record<string, string>> {
  const written: Record<string, string> = {};
  for (const { bindings = [], ...source } of sources) {
    const { sourceInstanceId } = source;
    const place = async (
      kind: 'source' | 'binding',
      bindingId: string | undefined,
      doc: object
    ) => {
      const files = await readEventFiles(directory);
      const ids = { sourceInstanceId, ...(bindingId === undefined ? {} : { bindingId }) };
      const held = (kind === 'source' ? files.sources : files.bindings).find(({ value }) => {
        const own = eventFileIds(value);
        return own.sourceInstanceId === sourceInstanceId && own.bindingId === bindingId;
      });
      const path = held?.file ?? newEventFilePath(files, kind, ids);
      await placeEventFile(directory, path, { version: 1, sourceInstanceId, ...doc });
      return path;
    };
    await place('source', undefined, source);
    for (const { binding, settings } of bindings)
      written[binding.bindingId] = await place('binding', binding.bindingId, {
        ...(settings && { settings }),
        binding,
      });
  }
  return written;
}

/** A host over the owned files of `directory`, loaded once; any fault fails the test. */
export async function loadTestSourceHost(
  directory: string,
  dependencies: WebhookSourceHostDependencies,
  options: { host?: EventSetHost; bundled?: BundledSourcePlugins } = {}
): Promise<WebhookSourcePluginHost> {
  const { host = 'server', bundled = {} } = options;
  const events = createEventSet({ host, bundled, directory });
  const { faults } = await events.refresh();
  if (faults.length > 0) throw new Error(faults.map(({ reason }) => reason).join('\n'));
  return createWebhookSourceHost(events, dependencies);
}

/** A recorder that writes nothing, for a test that is not about the watcher's record. */
export const unrecorded: Pick<EventWatcherRecorder, 'runs' | 'pass'> = {
  runs: async () => undefined,
  pass: async () => undefined,
};
