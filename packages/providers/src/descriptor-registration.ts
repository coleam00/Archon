import { z } from 'zod';
import {
  InvalidProviderRunConfigError,
  isMaintainedProvider,
  hasValidProviderCapabilities,
  type IAgentProvider,
  type ProviderRegistration,
  type ProviderDefaults,
} from '@archon/provider-contract';
import {
  providerPluginDescriptorSchema,
  type ProviderPluginDescriptor,
} from '@archon/provider-contract/plugin';
import { normalizeCredentialVendor } from './credential-catalog';
import { configErrorMessageAt, modelConfigSchema, scopedConfigSchema } from './scoped-config';

/**
 * A provider's registration from its plugin descriptor: the one place a provider's config
 * is parsed and a schema issue becomes an `InvalidProviderRunConfigError`. The host gives a
 * factory that runs the provider as a process; in-process test registration gives one that
 * builds the SDK provider, so tests parse config exactly as the host does.
 */
export function descriptorRegistration(
  input: ProviderPluginDescriptor,
  factory: (descriptor: ProviderPluginDescriptor) => IAgentProvider,
  /** Host policy checks on the validated descriptor, run before the config schemas compile. */
  checkDescriptor?: (descriptor: ProviderPluginDescriptor) => void
): ProviderRegistration {
  const descriptor = providerPluginDescriptorSchema.parse(input);
  if (!hasValidProviderCapabilities(descriptor.capabilities)) {
    throw new Error(`Provider plugin ${descriptor.id}: sessionFork requires sessionResume`);
  }
  checkDescriptor?.(descriptor);
  const config = descriptor.config;
  const legacySchema = z.fromJSONSchema(descriptor.configSchema);
  const schemas = config
    ? {
        install: scopedConfigSchema(config.install, config.stripUnknownKeys === true, false),
        run: scopedConfigSchema(config.run, config.stripUnknownKeys === true, false),
        snapshot: scopedConfigSchema(config.snapshot, config.stripUnknownKeys === true, true),
      }
    : { install: legacySchema, run: legacySchema, snapshot: legacySchema };
  const jsonSchemas = config ?? {
    install: descriptor.configSchema,
    run: descriptor.configSchema,
    snapshot: descriptor.configSchema,
  };
  const specs = descriptor.credentials.specs;
  const runSchema: z.core.JSONSchema.BaseSchema = config?.run ?? descriptor.configSchema;
  const runModel = modelConfigSchema(runSchema);
  return {
    id: descriptor.id,
    displayName: descriptor.displayName,
    capabilities: descriptor.capabilities,
    builtIn: isMaintainedProvider(descriptor.id),
    ...(descriptor.ownsUnprefixedModelRefs ? { ownsUnprefixedModelRefs: true } : {}),
    ...(descriptor.skillDiscovery ? { skillDiscovery: descriptor.skillDiscovery } : {}),
    credentials: {
      ...descriptor.credentials,
      // Vendor lookup receives only a model, so unrelated required run settings
      // must not prevent validation and normalization of the model field.
      vendorFor(model): string | undefined {
        if (specs.length === 1) return specs[0].vendor;
        if (model === undefined) return undefined;
        const parsed = runModel.safeParse({ model });
        if (!parsed.success) return undefined;
        const prefix = normalizeCredentialVendor(parsed.data.model.split('/')[0]);
        return specs.find(spec => spec.vendor === prefix)?.vendor;
      },
    },
    parseConfig(raw, scope): ProviderDefaults {
      const parsed = schemas[scope].safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = [
          ...issue.path,
          ...(issue.code === 'unrecognized_keys' ? [issue.keys[0]] : []),
        ];
        // A field that declares an authored message reports it; others keep Zod's own message.
        throw new InvalidProviderRunConfigError(
          path.join('.'),
          configErrorMessageAt(jsonSchemas[scope], path) ?? issue.message
        );
      }
      return z.record(z.string(), z.unknown()).parse(parsed.data);
    },
    factory: () => factory(descriptor),
  };
}
