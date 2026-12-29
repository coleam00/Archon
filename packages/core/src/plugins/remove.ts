import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isBinaryReceipt, type PluginManifest } from '@archon/plugin-manifest';
import { packTreePath, receiptPath, scanReceipts } from '@archon/plugin-manifest/store';
import type { PluginEnvironment } from './common';
import type { PluginRef } from './source';

export interface RemoveResult {
  /** Undefined when its receipt is broken, so nothing says what it was. */
  kind: PluginManifest['kind'] | undefined;
  /** What was done, a line each. */
  report: string[];
}

/** Removes the files an installed plugin wrote. */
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
  let removed: string;
  if (isBinaryReceipt(receipt)) {
    for (const file of receipt.files) await rm(join(env.pluginsDir, file.path), { force: true });
    removed = receipt.files.map(file => file.path).join(', ');
  } else {
    removed = packTreePath(env.pluginsDir, receipt.id, receipt.commit);
    await rm(removed, { recursive: true, force: true });
  }
  await rm(receiptPath(env.pluginsDir, ref.id));
  return { kind: receipt.manifest.kind, report: [`Removed ${ref.id}: ${removed}`] };
}
