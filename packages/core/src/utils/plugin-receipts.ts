import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import { scanReceipts } from '@archon/plugin-manifest/store';
import { brokenReceiptNote } from '../plugins/common';

export async function loadRuntimeReceipts(pluginsDir: string) {
  const { receipts, broken } = await scanReceipts(pluginsDir);
  for (const entry of broken) {
    createLogger('core.plugin-receipts').warn(
      { receipt: entry.file, reason: entry.message },
      brokenReceiptNote(entry)
    );
    tellOperator(brokenReceiptNote(entry));
  }
  return receipts;
}
