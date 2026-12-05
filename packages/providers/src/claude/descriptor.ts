import { PROVIDER_PLUGIN_PROTOCOL } from '@archon/provider-contract/plugin/wire';
import { z } from 'zod';
import { BUNDLED_VERSION } from '@archon/paths';
import { providerPluginDescriptorSchema } from '@archon/provider-contract/plugin/wire';
import { CLAUDE_CAPABILITIES, CLAUDE_SKILL_DISCOVERY } from './capabilities';
import { configSchemas } from './config';
import { gatewayCredentialCatalog } from '../shared/gateway';

export const credentials = gatewayCredentialCatalog(
  {
    vendor: 'anthropic',
    displayName: 'Anthropic',
    kinds: ['api_key', 'subscription'],
  },
  'anthropic-gateway'
);

export const descriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: 'claude',
  displayName: 'Claude (Anthropic)',
  version: BUNDLED_VERSION,
  capabilities: CLAUDE_CAPABILITIES,
  skillDiscovery: CLAUDE_SKILL_DISCOVERY,
  credentials,
  configSchema: z.toJSONSchema(configSchemas.install, { io: 'input' }),
  config: {
    install: z.toJSONSchema(configSchemas.install, { io: 'input' }),
    run: z.toJSONSchema(configSchemas.run, { io: 'input' }),
    snapshot: z.toJSONSchema(configSchemas.snapshot, { io: 'input' }),
    stripUnknownKeys: true,
  },
});
