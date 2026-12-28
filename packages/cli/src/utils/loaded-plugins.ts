import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { getPluginsPath } from '@archon/paths';
import { RECEIPT_FILE } from '@archon/plugin-manifest/store';

/** Where the installed plugins' receipts are, under the install's home. */
export function installedPluginsPath(): string {
  return join(getPluginsPath(), 'installed');
}

/**
 * Names the plugins installed right now by their receipt files, which an install, update or
 * removal writes last. A process registers its plugins once, at start, so comparing this with
 * its start value tells it they moved on.
 */
export function installedPluginsIdentity(): string {
  const root = installedPluginsPath();
  // Checked on its own: on Windows, Bun's recursive readdir reports a missing directory as EINVAL.
  if (!existsSync(root)) return '';
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(entry => basename(entry) === RECEIPT_FILE)
    .sort()
    .map(entry => {
      const file = statSync(join(root, entry), { throwIfNoEntry: false });
      return `${entry}:${String(file?.ino)}:${String(file?.mtimeMs)}:${String(file?.size)}`;
    })
    .join('\n');
}

let loaded: string | undefined;

/** Record the plugins this process is about to register. Called before it registers them. */
export function recordLoadedPlugins(): void {
  loaded ??= installedPluginsIdentity();
}

/** The plugins this process registered; those installed now when it recorded none. */
export function loadedPluginsIdentity(): string {
  return loaded ?? installedPluginsIdentity();
}
