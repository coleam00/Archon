/**
 * The keys a pack is filed under. A leaf module, so the input contract and the settings
 * reader can name a pack's settings file without importing discovery.
 */
import type { WorkflowPack } from './schemas/pack-settings';

/** An installed pack's key, and the settings key of any pack published as `<owner>/<name>`. */
export function installedPackKey(owner: string, name: string): string {
  return `${owner}.${name}`;
}

/** The owner and name an {@link installedPackKey} joins, or null for a key that is not one. */
export function splitInstalledPackKey(key: string): { owner: string; name: string } | null {
  const separator = key.indexOf('.');
  return separator < 1 ? null : { owner: key.slice(0, separator), name: key.slice(separator + 1) };
}

/**
 * The name of a pack's project settings file, `.archon/packs/<settings key>.yaml`:
 * `<owner>.<name>` for a pack whose published identity discovery knows (an installed pack,
 * or a pack folder whose manifest declares its `owner`), so both read one file; the
 * discovery key for any other pack.
 */
export function packSettingsKey(pack: Pick<WorkflowPack, 'key' | 'published'>): string {
  return pack.published ? installedPackKey(pack.published.owner, pack.published.name) : pack.key;
}
