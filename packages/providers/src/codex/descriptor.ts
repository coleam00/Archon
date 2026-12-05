import { PROVIDER_PLUGIN_PROTOCOL } from '@archon/provider-contract/plugin/wire';
import { z } from 'zod';
import { BUNDLED_VERSION } from '@archon/paths';
import { providerPluginDescriptorSchema } from '@archon/provider-contract/plugin/wire';
import { CODEX_CAPABILITIES } from './capabilities';
import { configSchemas } from './config';
import { gatewayCredentialCatalog } from '../shared/gateway';

export const credentials = gatewayCredentialCatalog(
  {
    vendor: 'openai',
    displayName: 'OpenAI',
    kinds: ['api_key', 'subscription'],
  },
  'openai-gateway'
);

export const descriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: 'codex',
  displayName: 'Codex (OpenAI)',
  version: BUNDLED_VERSION,
  capabilities: CODEX_CAPABILITIES,
  credentials,
  configSchema: z.toJSONSchema(configSchemas.install, { io: 'input' }),
  config: {
    install: z.toJSONSchema(configSchemas.install, { io: 'input' }),
    run: z.toJSONSchema(configSchemas.run, { io: 'input' }),
    snapshot: z.toJSONSchema(configSchemas.snapshot, { io: 'input' }),
    stripUnknownKeys: true,
  },
});
