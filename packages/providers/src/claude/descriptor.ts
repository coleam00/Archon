import { PROVIDER_PLUGIN_PROTOCOL } from '@archon/provider-contract/plugin/wire';
import { z } from 'zod';
import { BUNDLED_VERSION } from '@archon/paths';
import { providerPluginDescriptorSchema } from '@archon/provider-contract/plugin/wire';
import { CLAUDE_CAPABILITIES, CLAUDE_SKILL_DISCOVERY } from './capabilities';
import { configSchemas } from './config';
import { singleVendorCatalog } from '../credential-catalog';

export const descriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: 'claude',
  displayName: 'Claude (Anthropic)',
  version: BUNDLED_VERSION,
  capabilities: CLAUDE_CAPABILITIES,
  skillDiscovery: CLAUDE_SKILL_DISCOVERY,
  credentials: {
    kind: 'static',
    specs: singleVendorCatalog({
      vendor: 'anthropic',
      displayName: 'Anthropic',
      kinds: ['api_key', 'subscription'],
      // CLAUDE_API_KEY is Archon's alias, mirrored to ANTHROPIC_API_KEY before Claude Code starts.
      envVars: [
        'ANTHROPIC_API_KEY',
        'CLAUDE_API_KEY',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'ANTHROPIC_AUTH_TOKEN',
      ],
    }).specs,
  },
  configSchema: z.toJSONSchema(configSchemas.install, { io: 'input' }),
  config: {
    install: z.toJSONSchema(configSchemas.install, { io: 'input' }),
    run: z.toJSONSchema(configSchemas.run, { io: 'input' }),
    snapshot: z.toJSONSchema(configSchemas.snapshot, { io: 'input' }),
    stripUnknownKeys: true,
  },
});
