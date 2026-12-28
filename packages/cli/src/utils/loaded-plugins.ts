import { statSync } from 'node:fs';
import { join } from 'node:path';
import { getPluginsPath } from '@archon/paths';
import { installedPluginsPath, receiptEntries } from '@archon/plugin-manifest/store';

/**
 * Names the plugins installed right now by their receipt files, which an install, update or
 * removal writes last. A process registers its plugins once, at start, so comparing this with
 * its start value tells it they moved on.
 */
export function installedPluginsIdentity(): string {
  const pluginsDir = getPluginsPath();
  const root = installedPluginsPath(pluginsDir);
  return receiptEntries(pluginsDir)
    .map(entry => {
      const file = statSync(join(root, entry), { throwIfNoEntry: false });
      return `${entry}:${String(file?.ino)}:${String(file?.mtimeMs)}:${String(file?.size)}`;
    })
    .join('\n');
}

let loaded: string | undefined;

/** Record the plugins this process is about to register. Called before it registers them. */
export function recordLoadedPlugins(): void {
  loaded = installedPluginsIdentity();
}

/** The plugins this process registered. */
export function loadedPluginsIdentity(): string {
  // Reading them now instead would hide every change since they were registered.
  if (loaded === undefined)
    throw new Error('The plugins this process registered were not recorded before it did.');
  return loaded;
}
