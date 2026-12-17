/** Named AI-provider credentials: the boot key check, the vendor catalog, API-key connect and the OAuth bridge. */
export { assertProviderKeysKeyAtBoot } from './config';
export { LEGACY_VENDOR_ALIASES, normalizeCredentialVendor } from './delivery';
export {
  listConnectableVendors,
  isConnectableVendor,
  buildAgentCredentialMatrix,
  type AgentCredentialStatus,
  type AgentCredentialMatrixEntry,
  type AgentReadiness,
} from './catalog';
export {
  persistProviderApiKey,
  InvalidProviderKeyError,
  credentialNameError,
} from './connect-service';
export { SUBSCRIPTION_PROVIDERS } from './oauth-providers';
export { startOAuth, pollOAuth } from './oauth-bridge';
