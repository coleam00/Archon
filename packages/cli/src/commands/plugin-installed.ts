/** `archon plugin remove | copy | list`: operations on plugins already installed. */
import { cp, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isBinaryReceipt } from '@archon/plugin-manifest';
import { packTreePath, receiptPath, scanReceipts } from '@archon/plugin-manifest/store';
import type { PluginRef } from '@archon/core/plugins/source';
import { installedPlugins, type ConfiguredRow } from '@archon/core/plugins/installed';
import type { PluginUpdate, UpdateTarget } from '@archon/core/plugins/updates';
import { writeJsonLine } from '../utils/stdout';
import {
  brokenReceiptNote,
  pathExists,
  type PluginCommandEnvironment,
  type PluginEnvironment,
} from '@archon/core/plugins/common';

export async function removePlugin(ref: PluginRef, env: PluginEnvironment): Promise<void> {
  const { receipts, broken } = await scanReceipts(env.pluginsDir);
  const brokenSelf = broken.find(entry => entry.id === ref.id);
  if (brokenSelf) {
    await rm(brokenSelf.file);
    console.log(
      `Removed the ${brokenSelf.unavailableReason ? 'unavailable' : 'unreadable'} receipt of ${ref.id}: ${brokenSelf.file}. File ownership could not be verified, so the files were left in place; look for its executable in ${env.pluginsDir} or its workflow pack under ${join(env.pluginsDir, 'packs', ...ref.id.split('/'))}.`
    );
    return;
  }
  const receipt = receipts.find(candidate => candidate.id === ref.id);
  if (!receipt) throw new Error(`${ref.id} is not installed`);
  let removed: string;
  if (isBinaryReceipt(receipt)) {
    for (const file of receipt.files) await rm(join(env.pluginsDir, file.path), { force: true });
    removed = receipt.files.map(file => file.path).join(', ');
  } else {
    removed = packTreePath(env.pluginsDir, receipt.id, receipt.commit);
    await rm(removed, { recursive: true, force: true });
  }
  await rm(receiptPath(env.pluginsDir, ref.id));
  console.log(`Removed ${ref.id}: ${removed}`);
}

/** Makes an ordinary project copy of an installed pack; the copy is the project's from then on. */
export async function copyPlugin(ref: PluginRef, env: PluginCommandEnvironment): Promise<void> {
  const { receipts, broken } = await scanReceipts(env.pluginsDir);
  const brokenSelf = broken.find(entry => entry.id === ref.id);
  if (brokenSelf) throw new Error(brokenReceiptNote(brokenSelf));
  const receipt = receipts.find(candidate => candidate.id === ref.id);
  if (!receipt) throw new Error(`${ref.id} is not installed`);
  if (receipt.manifest.kind !== 'workflow-pack') {
    throw new Error(`${ref.id} is a ${receipt.manifest.kind} plugin; only workflow packs copy`);
  }
  const { resolveDiscoveryCwd } = await import('../utils/project-cwd');
  const project = await resolveDiscoveryCwd(env.projectDir);
  const target = join(project, '.archon', 'workflows', receipt.manifest.name);
  if (await pathExists(target)) {
    throw new Error(`${target} already exists. Move or delete it, then retry.`);
  }
  await mkdir(dirname(target), { recursive: true });
  await cp(packTreePath(env.pluginsDir, receipt.id, receipt.commit), target, { recursive: true });
  console.log(`Copied ${ref.id} (commit ${receipt.commit}) to ${target}`);
  console.log(
    '  Its workflows are now project workflows under their own names. `archon plugin update` does not change this copy.'
  );
}

function configuredLine(row: ConfiguredRow): string {
  if ('problem' in row) {
    const source = 'source' in row ? `${row.source}: ` : '';
    return `-  ${row.kind}  unavailable  ${source}${row.problem}`;
  }
  return `${row.plugin}  ${row.kind}  from config  ${row.source}  command ${row.command}`;
}

export interface ListOptions {
  json?: boolean;
  /** Also ask GitHub what `update` would install for each plugin. */
  updates?: boolean;
}

/** The last column of `archon plugin list --updates`. */
export function updateLabel(update: PluginUpdate): string {
  switch (update.state) {
    case 'current':
      return 'up to date';
    case 'pinned':
      return 'pinned';
    case 'follows-archon':
      return 'updates with Archon';
    case 'runs-from-source':
      return 'not used: this Archon runs it from source';
    case 'available':
      return `update installs ${targetLabel(update)}`;
    case 'blocked':
      return `update to ${targetLabel(update)} refused: ${update.reason}`;
    case 'unknown':
      // A failed git command's reason spans lines; `--json` carries all of it.
      return `update unknown: ${update.reason.split('\n', 1)[0]}`;
  }
}

function targetLabel({ tag, commit }: UpdateTarget): string {
  return tag ?? commit.slice(0, 12);
}

export async function listPlugins(
  env: PluginCommandEnvironment,
  { json = false, updates = false }: ListOptions = {}
): Promise<void> {
  const { plugins, broken, configured } = await installedPlugins(env, { updates });
  if (json) {
    await writeJsonLine({ plugins, broken, configured });
    return;
  }
  if (plugins.length === 0 && broken.length === 0 && configured.length === 0) {
    console.log('No plugins installed.');
    return;
  }
  for (const { id, kind, tag, commit, archon, executable, update } of plugins) {
    // A forge refusal names the executable that refused; this ties it to its receipt id.
    const refusedAs = kind === 'forge' ? `  executable ${executable}` : '';
    console.log(
      `${id}  ${kind}  ${tag ?? '-'}  ${commit.slice(0, 12)}  archon ${archon ?? 'any'}${refusedAs}${update ? `  ${updateLabel(update)}` : ''}`
    );
  }
  for (const { id, state, message } of broken) console.log(`${id}  ${state}  ${message}`);
  for (const row of configured) console.log(configuredLine(row));
}
