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

function loadedLine(packKey: string, copy: PackCopy, source: string): string {
  return `Pack '${packKey}' loaded from ${describeCopy(copy, source)}.`;
}

function otherCopyLine(copy: PackCopy, source: string): string {
  return `Another copy is in reach: '${copy.key}' at ${describeCopy(copy, source)}.`;
}

/**
 * Which copy of the pack was read, and every other copy in reach with how to choose it.
 * A binding discovered from `--workflow-source` refuses an installed workflow, so with an
 * explicit source the hint for an installed copy drops the flag.
 */
export function copyLines(
  packKey: string,
  { loaded, otherCopies }: { loaded: readonly PackCopy[]; otherCopies: readonly PackCopy[] },
  source: string,
  explicitSource: boolean
): string[] {
  const choose = (copy: PackCopy): string =>
    copy.source === 'installed' && explicitSource
      ? `Drop --workflow-source and name '${copy.key}' to use it.`
      : `Name '${copy.key}' to use it.`;
  return [
    ...loaded.map(copy => loadedLine(packKey, copy, source)),
    ...otherCopies.map(copy => `${otherCopyLine(copy, source)} ${choose(copy)}`),
  ];
}
