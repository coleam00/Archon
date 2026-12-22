import { randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { isPluginId, type PluginManifest } from '@archon/plugin-manifest';
import type { InstallKind } from '@archon/paths/install-kind';
import type { BrokenReceipt } from '@archon/plugin-manifest/store';

export interface PluginEnvironment {
  /** `ARCHON_HOME/plugins`, the directory forge discovery scans. */
  pluginsDir: string;
  archonVersion: string;
  /** Where `copy` starts looking for its project: the working directory, or `--cwd`. */
  projectDir: string;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Replaced only by tests, which serve a GitHub fixture from local HTTP and a file URL. */
  githubUrl?: string;
  rawUrl?: string;
  /** Replaced only by tests, like the two above. */
  catalogUrl?: string;
  /** Replaced only by tests; the running install's own kind otherwise. */
  installKind?: InstallKind;
}

/** What `archon plugin` needs beyond an install. */
export interface PluginCommandEnvironment extends PluginEnvironment {
  /** The install's own config file, where `list` finds the plugins run from a command. */
  configPath: string;
}

/**
 * A name forge discovery never treats as a plugin: it does not start with
 * `archon-forge-`, so a half-written binary is never executed by a concurrent scan.
 */
export function stagingName(fileName: string): string {
  return `.${fileName}.${randomBytes(6).toString('hex')}.partial${fileName.endsWith('.exe') ? '.exe' : ''}`;
}

export function brokenReceiptNote(broken: BrokenReceipt): string {
  if (!isPluginId(broken.id)) {
    return `${broken.message}. It is not where archon plugin writes receipts; delete it by hand (${broken.file})`;
  }
  if (broken.invalidLocation) {
    return `${broken.message}. Remove this receipt: archon plugin remove ${broken.id}`;
  }
  if (broken.unavailableReason) return broken.message;
  return `${broken.message}. Repair it: archon plugin update ${broken.id}, or archon plugin remove ${broken.id}`;
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** An update never changes what kind of plugin an id is. */
export function assertSameKind(
  id: string,
  installed: PluginManifest['kind'],
  resolved: PluginManifest['kind']
): void {
  if (installed === resolved) return;
  throw new Error(
    `${id} is now a ${resolved} plugin, not ${installed}. Remove it, then install it again.`
  );
}

/** Whether a manifest's `compatibility.archon` range, if it has one, holds this Archon. */
export function acceptsArchon(range: string | null | undefined, archonVersion: string): boolean {
  return !range || Bun.semver.satisfies(archonVersion, range);
}

export function assertCompatible(
  label: string,
  manifest: PluginManifest,
  archonVersion: string
): void {
  const range = manifest.compatibility?.archon;
  if (!acceptsArchon(range, archonVersion)) {
    throw new Error(`${label} requires Archon ${range}; this is Archon ${archonVersion}`);
  }
}
