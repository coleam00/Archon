import { PROVIDER_PLUGIN_PROTOCOL } from '@archon/provider-contract/plugin/wire';
import { BUNDLED_VERSION } from '@archon/paths';
import { providerPluginDescriptorSchema } from '@archon/provider-contract/plugin/wire';
import { configJsonSchema } from '@archon/provider-contract';
import { CODEX_CAPABILITIES } from './capabilities';
import { configSchemas } from './config';
import { singleVendorCatalog } from '../credential-catalog';
import { CODEX_CREDENTIAL_ENV } from './credential-env';

export const descriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: 'codex',
  displayName: 'Codex (OpenAI)',
  version: BUNDLED_VERSION,
  capabilities: CODEX_CAPABILITIES,
  credentials: {
    kind: 'static',
    specs: singleVendorCatalog({
      vendor: 'openai',
      displayName: 'OpenAI',
      kinds: ['api_key', 'subscription'],
      // Codex ignores OPENAI_API_KEY. The ChatGPT token pair is Archon's own delivery
      // of a connected subscription, not an install credential.
      envVars: [CODEX_CREDENTIAL_ENV.apiKey],
    }).specs,
  },
  configSchema: configJsonSchema(configSchemas.install),
  config: {
    install: configJsonSchema(configSchemas.install),
    run: configJsonSchema(configSchemas.run),
    snapshot: configJsonSchema(configSchemas.snapshot),
    stripUnknownKeys: true,
  },
});
