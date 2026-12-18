/**
 * What a command says about the pack copy it read: `pack graph` and `pack bindings` name
 * which copy of the pack they loaded, from where, and the other copies of the same pack in
 * reach. `pack bindings` refuses once, naming the folder's key, when the key it was given is
 * only the installed copy of the source folder.
 */
import { resolve } from 'node:path';
import type { PackCopy } from '@archon/workflows/pack-graph';
import type { WorkflowLoadResult } from '@archon/workflows/schemas/workflow';
import {
  isPublishedAs,
  sourcePackFolder,
  splitInstalledPackKey,
} from '@archon/workflows/workflow-source';

/** A copy as `<dir> (<scope>)`; `source` is the directory discovery read from. */
function describeCopy(copy: PackCopy, source: string): string {
  const dir = copy.dir ?? "this build's embedded bundled packs";
  const scope =
    copy.source === 'project' && copy.dir === resolve(source)
      ? 'project, the source directory is the pack folder'
      : copy.source;
  return `${dir} (${scope})`;
}

/**
 * Throws when `packKey` loaded only as an installed copy and the `--workflow-source` `source`
 * is that pack's own folder. A binding under a workflow source refuses an installed workflow,
 * so every binding would be refused one by one; this names the folder's key once instead.
 * The manifest decides what the folder is, so this holds when its workflows fail to load,
 * and their load errors follow the refusal.
 */
export async function refuseInstalledKeyForSourceFolder(
  source: string,
  packKey: string,
  copies: { loaded: readonly PackCopy[] },
  discovered: Pick<WorkflowLoadResult, 'errors'>
): Promise<void> {
  if (!copies.loaded.every(copy => copy.source === 'installed')) return;
  const installed = splitInstalledPackKey(packKey);
  const folder = await sourcePackFolder(source);
  if (installed === null || folder === null || !isPublishedAs(folder, installed)) return;
  const errors = [...new Set(discovered.errors.map(e => `  ${e.filename}: ${e.error}`))];
  throw new Error(
    [
      `--workflow-source ${source} is the folder of pack '${folder.name}'; '${packKey}' names the installed copy. To bind the folder's copy, name '${folder.name}'. To bind the installed copy, drop --workflow-source.`,
      ...(errors.length > 0 ? ['Discovery reported these load errors:', ...errors] : []),
    ].join('\n')
  );
}

export function loadedLine(packKey: string, copy: PackCopy, source: string): string {
  return `Pack '${packKey}' loaded from ${describeCopy(copy, source)}.`;
}

export function otherCopyLine(copy: PackCopy, source: string): string {
  return `Another copy is in reach: '${copy.key}' at ${describeCopy(copy, source)}.`;
}
