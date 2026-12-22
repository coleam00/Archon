/** `archon plugin remove | copy | list`: operations on plugins already installed. */
import { cp, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isBinaryReceipt } from '@archon/plugin-manifest';
import { packTreePath, receiptPath, scanReceipts } from '@archon/plugin-manifest/store';
import {
  configuredChatPlugins,
  configuredForgePlugins,
  type ConfiguredPlugin,
} from './configured-plugins';
import type { PluginRef } from './plugin-source';
import { pluginUpdates, updateLabel } from './plugin-updates';
import { writeJsonLine } from '../utils/stdout';
import {
  brokenReceiptNote,
  pathExists,
  type PluginCommandEnvironment,
  type PluginEnvironment,
} from './plugin-common';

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
export async function copyPlugin(ref: PluginRef, env: PluginEnvironment): Promise<void> {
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

/** A plugin the config runs from a command, or why it cannot be used. */
type ConfiguredRow = { kind: 'forge' | 'chat' } & (
  | ConfiguredPlugin
  // The config block itself could not be read, so no entry can be named.
  | { problem: string }
);

/** A config that cannot be read becomes one row, so the installed plugins are still listed. */
async function configuredRows(
  kind: ConfiguredRow['kind'],
  read: Promise<ConfiguredPlugin[]>
): Promise<ConfiguredRow[]> {
  try {
    return (await read).map(entry => ({ kind, ...entry }));
  } catch (error) {
    return [{ kind, problem: (error as Error).message }];
  }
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

export async function listPlugins(
  env: PluginCommandEnvironment,
  { json = false, updates = false }: ListOptions = {}
): Promise<void> {
  const scan = await scanReceipts(env.pluginsDir);
  const { receipts, broken } = scan;
  const [configured, updateOf] = await Promise.all([
    Promise.all([
      configuredRows('forge', configuredForgePlugins(env.configPath)),
      configuredRows('chat', configuredChatPlugins(env.configPath, env.pluginsDir)),
    ]).then(rows => rows.flat()),
    updates ? pluginUpdates(scan, env) : undefined,
  ]);
  if (json) {
    await writeJsonLine({
      plugins: receipts.map(receipt => ({
        id: receipt.id,
        kind: receipt.manifest.kind,
        name: receipt.manifest.name,
        tag: receipt.tag ?? null,
        commit: receipt.commit,
        archon: receipt.manifest.compatibility?.archon ?? null,
        installedAt: receipt.installedAt,
        ...(isBinaryReceipt(receipt) ? { executable: receipt.manifest.executable } : {}),
        ...(updateOf ? { update: updateOf.get(receipt.id) } : {}),
      })),
      broken: broken.map(entry => ({
        id: entry.id,
        state: entry.unavailableReason ? 'unavailable' : 'unreadable',
        message: brokenReceiptNote(entry),
      })),
      configured,
    });
    return;
  }
  if (receipts.length === 0 && broken.length === 0 && configured.length === 0) {
    console.log('No plugins installed.');
    return;
  }
  for (const receipt of receipts) {
    const archon = receipt.manifest.compatibility?.archon ?? 'any';
    // A forge refusal names the executable that refused; this ties it to its receipt id.
    const executable =
      receipt.manifest.kind === 'forge' ? `  executable ${receipt.manifest.executable}` : '';
    const update = updateOf?.get(receipt.id);
    console.log(
      `${receipt.id}  ${receipt.manifest.kind}  ${receipt.tag ?? '-'}  ${receipt.commit.slice(0, 12)}  archon ${archon}${executable}${update ? `  ${updateLabel(update)}` : ''}`
    );
  }
  for (const entry of broken) {
    console.log(
      `${entry.id}  ${entry.unavailableReason ? 'unavailable' : 'unreadable'}  ${brokenReceiptNote(entry)}`
    );
  }
  for (const row of configured) console.log(configuredLine(row));
}
