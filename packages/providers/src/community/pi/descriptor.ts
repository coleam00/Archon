import { PROVIDER_PLUGIN_PROTOCOL } from '@archon/provider-contract/plugin/wire';
import { BUNDLED_VERSION } from '@archon/paths';
import { providerPluginDescriptorSchema } from '@archon/provider-contract/plugin/wire';
import { configJsonSchema } from '@archon/provider-contract';
import { PI_CAPABILITIES } from './capabilities';
import { configSchemas } from './config';
import { PI_CREDENTIAL_SPECS, PI_PROVIDER_ENV_VARS } from './pi-vendor-map.generated';

export const descriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: 'pi',
  displayName: 'Pi',
  version: BUNDLED_VERSION,
  capabilities: PI_CAPABILITIES,
  credentials: {
    kind: 'static',
    specs: PI_CREDENTIAL_SPECS.map(spec => {
      const envVars = PI_PROVIDER_ENV_VARS[spec.vendor];
      return envVars ? { ...spec, envVars: [...envVars] } : spec;
    }),
  },
  configSchema: configJsonSchema(configSchemas.install),
  config: {
    install: configJsonSchema(configSchemas.install),
    run: configJsonSchema(configSchemas.run),
    snapshot: configJsonSchema(configSchemas.snapshot),
    stripUnknownKeys: true,
  },
  ownsUnprefixedModelRefs: true,
});
