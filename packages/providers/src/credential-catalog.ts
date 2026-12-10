import { PI_SUBSCRIPTION_BACKENDS } from './community/pi/pi-vendor-map.generated';

/**
 * Legacy credential ids → current vendor ids. Accepted at
 * every entry point (connect, delivery, CLI) so in-flight callers and
 * not-yet-migrated rows keep working; storage always uses the vendor id.
 */
export const LEGACY_VENDOR_ALIASES: Readonly<Record<string, string>> = {
  claude: 'anthropic',
  codex: 'openai',
  copilot: 'github-copilot',
  'azure-openai-responses': 'azure',
};

// A subscription backend's id names its vendor's credential (`openai-codex` → `openai`). Not a
// legacy alias: no stored row carries it, so the database migrations never rename one.
const SUBSCRIPTION_BACKEND_VENDORS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(PI_SUBSCRIPTION_BACKENDS).map(([vendor, backend]) => [backend, vendor])
);

/** Map a (possibly legacy) credential id or subscription backend id to its vendor id. */
export function normalizeCredentialVendor(id: string): string {
  return LEGACY_VENDOR_ALIASES[id] ?? SUBSCRIPTION_BACKEND_VENDORS[id] ?? id;
}
