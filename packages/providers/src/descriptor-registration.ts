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
import {
  configErrorMessageAt,
  modelConfigSchema,
  recordedConfigProjection,
  scopedConfigSchema,
} from './scoped-config';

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
  const legacy = {
    json: descriptor.configSchema,
    validator: z.fromJSONSchema(descriptor.configSchema),
  };
  const scoped = (json: z.core.JSONSchema.BaseSchema, snapshot: boolean) => ({
    json,
    validator: scopedConfigSchema(json, config?.stripUnknownKeys === true, snapshot),
  });
  const schemas = config
    ? {
        install: scoped(config.install, false),
        run: scoped(config.run, false),
        snapshot: scoped(config.snapshot, true),
      }
    : { install: legacy, run: legacy, snapshot: legacy };
  const recordedRun = recordedConfigProjection(schemas.run.json);
  const validate = (scope: keyof typeof schemas, raw: unknown): unknown => {
    const { json, validator } = schemas[scope];
    const parsed = validator.safeParse(raw);
    if (parsed.success) return parsed.data;
    const issue = parsed.error.issues[0];
    const path = [...issue.path, ...(issue.code === 'unrecognized_keys' ? [issue.keys[0]] : [])];
    // A refused record key has the path of its value, whose message would be the wrong one.
    const declared = issue.code === 'invalid_key' ? undefined : configErrorMessageAt(json, path);
    throw new InvalidProviderRunConfigError(path.join('.'), declared ?? issue.message);
  };
  const specs = descriptor.credentials.specs;
  const runModel = modelConfigSchema(schemas.run.json);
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
      // A run's recorded defaults may come from a newer binary. They are checked by the run
      // rules without the keys this provider does not declare, and returned as recorded:
      // they are run input, so the caller parses them with `run` exactly as before.
      if (scope === 'recorded') {
        const stored = recordedRun(raw);
        validate('run', stored);
        return z.record(z.string(), z.unknown()).parse(stored);
      }
      return z.record(z.string(), z.unknown()).parse(validate(scope, raw));
    },
    factory: () => factory(descriptor),
  };
}
