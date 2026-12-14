import { z } from 'zod';
import { BUNDLED_VERSION } from '@archon/paths';
import {
  PROVIDER_PLUGIN_PROTOCOL,
  providerPluginDescriptorSchema,
} from '@archon/provider-contract/plugin/wire';
import { CODEX_CAPABILITIES } from './capabilities';
import { configSchemas } from './config';
import { CODEX_CREDENTIAL_ENV } from './credential-env';

const installSchema = z.toJSONSchema(configSchemas.install, { io: 'input' });

export const descriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: 'codex',
  displayName: 'Codex (OpenAI)',
  version: BUNDLED_VERSION,
  capabilities: CODEX_CAPABILITIES,
  credentials: {
    kind: 'static',
    specs: [
      {
        vendor: 'openai',
        displayName: 'OpenAI',
        kinds: ['api_key', 'subscription'],
        // Codex ignores OPENAI_API_KEY. The ChatGPT token pair is Archon's own delivery
        // of a connected subscription, not an install credential.
        envVars: [CODEX_CREDENTIAL_ENV.apiKey],
      },
    ],
  },
  configSchema: installSchema,
  config: {
    install: installSchema,
    run: z.toJSONSchema(configSchemas.run, { io: 'input' }),
    snapshot: z.toJSONSchema(configSchemas.snapshot, { io: 'input' }),
    stripUnknownKeys: true,
  },
});
