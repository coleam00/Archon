import { singleVendorCatalog } from '../../credential-catalog';
import { isRegisteredProvider, registerProvider } from '../../registry';
import { deprecatedChatProviderNotice } from '../deprecation';

import { COPILOT_CAPABILITIES } from './capabilities';
import { parseCopilotConfigStrict } from './config';
import { COPILOT_TOKEN_ENV_KEY, CopilotProvider } from './provider';

/**
 * Register the GitHub Copilot community provider.
 *
 * Idempotent — safe to call multiple times, so process entrypoints (CLI,
 * server, config-loader) can each call it without coordination. Kept
 * separate from `registerBuiltinProviders()` because `builtIn: false` is
 * load-bearing: Copilot is a community provider and must not be conflated
 * with core providers until it's explicitly promoted.
 */
export function registerCopilotProvider(): void {
  if (isRegisteredProvider('copilot')) return;
  registerProvider({
    id: 'copilot',
    displayName: 'Copilot (GitHub)',
    factory: () => new CopilotProvider(),
    capabilities: COPILOT_CAPABILITIES,
    builtIn: false,
    deprecationNotice: deprecatedChatProviderNotice('Copilot'),
    parseConfig: parseCopilotConfigStrict,
    credentials: singleVendorCatalog({
      vendor: 'github-copilot',
      displayName: 'GitHub Copilot',
      kinds: ['api_key', 'subscription'],
      // GH_TOKEN and GITHUB_TOKEN count only with `useLoggedInUser: false`, a config
      // readiness does not see.
      envVars: [COPILOT_TOKEN_ENV_KEY],
    }),
  });
}
