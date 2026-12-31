/** `archon plugin remove | copy | list`: operations on plugins already installed, and copies of bundled packs. */
import { cp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { retryWindowsHandles } from '@archon/paths/windows-handles';
import {
  isBinaryReceipt,
  isFolderPackReceipt,
  isPackReceipt,
  packRevision,
} from '@archon/plugin-manifest';
import { packTreePath, receiptPath, scanReceipts } from '@archon/plugin-manifest/store';
import type { PluginRef } from '@archon/core/plugins/source';
import {
  installedPlugins,
  type ConfiguredRow,
  type InstalledPlugin,
} from '@archon/core/plugins/installed';
import type { CommitTarget, PluginUpdate } from '@archon/core/plugins/updates';
import { writeJsonLine } from '../utils/stdout';
import { filesLabel } from './plugin-pack';
import { changeInstalledFiles } from './publish-plugin';
import {
  brokenReceiptNote,
  pathExists,
  type PluginCommandEnvironment,
  type PluginEnvironment,
  stagingName,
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
  const files = isBinaryReceipt(receipt)
    ? receipt.files.map(file => file.path)
    : [packTreePath(env.pluginsDir, receipt.id, packRevision(receipt))];
  await changeInstalledFiles(env.pluginsDir, {
    leaving: [
      ...files.map(file => resolve(env.pluginsDir, file)),
      receiptPath(env.pluginsDir, ref.id),
    ],
    staged: [],
  });
  console.log(`Removed ${ref.id}: ${files.join(', ')}`);
}

/** Makes an ordinary project copy of an installed pack; the copy is the project's from then on. */
export async function copyPlugin(ref: PluginRef, env: PluginCommandEnvironment): Promise<void> {
  const { receipts, broken } = await scanReceipts(env.pluginsDir);
  const brokenSelf = broken.find(entry => entry.id === ref.id);
  if (brokenSelf) throw new Error(brokenReceiptNote(brokenSelf));
  const receipt = receipts.find(candidate => candidate.id === ref.id);
  if (!receipt) throw new Error(`${ref.id} is not installed`);
  if (!isPackReceipt(receipt)) {
    throw new Error(`${ref.id} is a ${receipt.manifest.kind} plugin; only workflow packs copy`);
  }
  const target = await copyPackIntoProject(receipt.manifest.name, env, staging =>
    cp(packTreePath(env.pluginsDir, receipt.id, packRevision(receipt)), staging, {
      recursive: true,
    })
  );
  const revision = isFolderPackReceipt(receipt)
    ? filesLabel(receipt.folder.digest)
    : `commit ${receipt.commit}`;
  console.log(`Copied ${ref.id} (${revision}) to ${target}`);
  console.log(
    '  Its workflows are now project workflows under their own names. `archon plugin update` does not change this copy.'
  );
}

/** Makes an ordinary project copy of a pack this build bundles. */
export async function copyBundledPack(
  name: string,
  env: Pick<PluginCommandEnvironment, 'archonVersion' | 'projectDir'>
): Promise<void> {
  const { readBundledPacks } = await import('@archon/workflows/bundled-scope');
  const packs = await readBundledPacks();
  const files = packs.get(name);
  if (files === undefined) {
    throw new Error(
      `${name} is not a bundled pack (bundled: ${[...packs.keys()].join(', ') || 'none'}). An installed plugin is named by its id, owner/repo[/path].`
    );
  }
  const target = await copyPackIntoProject(name, env, async staging => {
    for (const [path, content] of files) {
      await mkdir(dirname(join(staging, path)), { recursive: true });
      await writeFile(join(staging, path), content);
    }
  });
  console.log(`Copied the bundled ${name} pack (Archon ${env.archonVersion}) to ${target}`);
  console.log(
    '  Its workflows are now project workflows under their own names. An Archon update does not change this copy.'
  );
}

/**
 * Puts what `write` leaves in the folder it is given at the project's `.archon/workflows/<name>`
 * and returns that path. An existing folder is never overwritten. The copy is written in
 * `.archon/` and renamed when it is complete; one that fails part way is removed. It is not
 * written in `workflows/`, where discovery would report what a killed copy leaves as an invalid
 * pack.
 */
export async function copyPackIntoProject(
  name: string,
  env: Pick<PluginCommandEnvironment, 'projectDir'>,
  write: (staging: string) => Promise<void>
): Promise<string> {
  const { resolveDiscoveryCwd } = await import('../utils/project-cwd');
  const workflows = join(await resolveDiscoveryCwd(env.projectDir), '.archon', 'workflows');
  const target = join(workflows, name);
  if (await pathExists(target)) {
    throw new Error(`${target} already exists. Move or delete it, then retry.`);
  }
  await mkdir(workflows, { recursive: true });
  const staging = join(dirname(workflows), stagingName(name));
  try {
    await mkdir(staging);
    await write(staging);
    await retryWindowsHandles('rename', target, () => rename(staging, target));
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return target;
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
  /** Also look up what `update` would install for each plugin. */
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
      return 'folder' in update
        ? `update installs the changes in ${update.folder}`
        : `update installs ${targetLabel(update)}`;
    case 'blocked':
      return 'folder' in update
        ? `update from ${update.folder} refused: ${update.reason.split('\n', 1)[0]}`
        : `update to ${targetLabel(update)} refused: ${update.reason}`;
    case 'unknown':
      // A failed git command's reason spans lines; `--json` carries all of it.
      return `update unknown: ${update.reason.split('\n', 1)[0]}`;
  }
}

function targetLabel({ tag, commit }: CommitTarget): string {
  return tag ?? commit.slice(0, 12);
}

function pluginLine(plugin: InstalledPlugin): string {
  const { id, kind, archon, executable, update } = plugin;
  const version = plugin.folder
    ? `folder  ${filesLabel(plugin.folder.digest)}`
    : `${plugin.tag ?? '-'}  ${plugin.commit.slice(0, 12)}`;
  // A forge refusal names the executable that refused; this ties it to its receipt id.
  const refusedAs = kind === 'forge' ? `  executable ${executable}` : '';
  const from = plugin.folder ? `  ${plugin.folder.path}` : '';
  return `${id}  ${kind}  ${version}  archon ${archon ?? 'any'}${refusedAs}${from}${update ? `  ${updateLabel(update)}` : ''}`;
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
  for (const plugin of plugins) console.log(pluginLine(plugin));
  for (const { id, state, message } of broken) console.log(`${id}  ${state}  ${message}`);
  for (const row of configured) console.log(configuredLine(row));
}
