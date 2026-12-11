import {
  getDecryptedProviderCredential,
  listUserProviderKeys,
  type StoredCredential,
} from '../db/user-provider-key-store';
import type { StoredCredentialKind } from '@archon/provider-contract';
import { normalizeCredentialVendor } from './delivery';

export interface UserProviderCredential {
  provider: string;
  vendor: string;
  stored: StoredCredential;
}

/**
 * The user's stored credentials, one per vendor, decrypted (and an OAuth grant refreshed)
 * only for the rows `selects` keeps, so an unrelated vendor's credential is never touched.
 */
export async function resolveUserProviderCredentials(
  userId: string,
  selects: (vendor: string, kind: StoredCredentialKind) => boolean = () => true
): Promise<UserProviderCredential[]> {
  const rows = new Map<string, string>();
  for (const { provider, kind } of await listUserProviderKeys(userId)) {
    const vendor = normalizeCredentialVendor(provider);
    if (!selects(vendor, kind)) continue;
    if (!rows.has(vendor) || provider === vendor) rows.set(vendor, provider);
  }
  return Promise.all(
    [...rows].map(async ([vendor, provider]) => ({
      provider,
      vendor,
      stored: await getDecryptedProviderCredential(userId, provider),
    }))
  );
}
