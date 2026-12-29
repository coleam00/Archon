/** Which installed plugins a release binary moves with itself, for `archon update` and `plugin list --updates`. */
import {
  FIRST_PARTY_PLUGIN_REPO,
  isBinaryReceipt,
  isMaintainedProviderPlugin,
  isProviderReceipt,
} from '@archon/plugin-manifest';
import type { ReceiptScan } from '@archon/plugin-manifest/store';
import { isMaintainedProvider } from '@archon/provider-contract';

/**
 * The installed plugins the update brings to the new version: the maintained providers it
 * runs `archon provider add` for, and the other first-party binary plugins (forge, chat) it
 * runs `archon plugin update` for. Third-party plugins and workflow packs are listed, not
 * touched: their compatibility is their author's.
 */
export function pluginsToUpdate({ receipts, broken }: ReceiptScan): {
  providers: string[];
  plugins: string[];
  untouched: string[];
} {
  const firstParty = (id: string) =>
    id.toLowerCase().startsWith(`${FIRST_PARTY_PLUGIN_REPO.toLowerCase()}/`);
  const providers: string[] = [];
  const plugins: string[] = [];
  const untouched: string[] = [];
  for (const receipt of receipts) {
    if (
      isProviderReceipt(receipt) &&
      isMaintainedProvider(receipt.descriptor.id) &&
      isMaintainedProviderPlugin(receipt.id, receipt.descriptor.id)
    )
      providers.push(receipt.descriptor.id);
    else if (isBinaryReceipt(receipt) && firstParty(receipt.id)) plugins.push(receipt.id);
    else untouched.push(receipt.id);
  }
  // A provider receipt of an older protocol reads as broken; `provider add` replaces it.
  for (const entry of broken) {
    const provider = entry.incompatibleProviderReceipt?.descriptor.id;
    if (
      provider !== undefined &&
      isMaintainedProvider(provider) &&
      isMaintainedProviderPlugin(entry.id, provider)
    )
      providers.push(provider);
    else untouched.push(entry.id);
  }
  return { providers, plugins, untouched };
}
