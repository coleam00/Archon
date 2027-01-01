import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isBinaryReceipt, packRevision, type PluginManifest } from '@archon/plugin-manifest';
import { packTreePath, receiptPath, scanReceipts } from '@archon/plugin-manifest/store';
import type { PluginEnvironment } from './common';
import { changeInstalledFiles } from './publish';
import type { PluginRef } from './source';

interface RemoveResult {
  /** Undefined when its receipt is broken, so nothing says what it was. */
  kind: PluginManifest['kind'] | undefined;
  /** What was done, a line each. */
  report: string[];
}

/** Removes the files an installed plugin wrote. Call it under the plugin mutation lock. */
export async function removePlugin(ref: PluginRef, env: PluginEnvironment): Promise<RemoveResult> {
  const { receipts, broken } = await scanReceipts(env.pluginsDir);
  const brokenSelf = broken.find(entry => entry.id === ref.id);
  if (brokenSelf) {
    await rm(brokenSelf.file);
    return {
      kind: undefined,
      report: [
        `Removed the ${brokenSelf.unavailableReason ? 'unavailable' : 'unreadable'} receipt of ${ref.id}: ${brokenSelf.file}. File ownership could not be verified, so the files were left in place; look for its executable in ${env.pluginsDir} or its workflow pack under ${join(env.pluginsDir, 'packs', ...ref.id.split('/'))}.`,
      ],
    };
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
  return { kind: receipt.manifest.kind, report: [`Removed ${ref.id}: ${files.join(', ')}`] };
}
