import { descriptorRegistration } from '@archon/providers/descriptor-registration';
import type { ProviderRegistration } from '@archon/provider-contract';
import type { ProviderPluginDescriptor } from '@archon/provider-contract/plugin';
import { KNOWN_VENDORS } from '../credentials/delivery';
import { ProcessAgentProvider, type ProcessProviderOrigin } from './process-provider';

export function processProviderRegistration(
  input: ProviderPluginDescriptor,
  argv: readonly [string, ...string[]],
  origin: ProcessProviderOrigin = 'installed'
): ProviderRegistration {
  const registration = descriptorRegistration(
    input,
    descriptor => new ProcessAgentProvider(descriptor, argv, origin)
  );
  // `descriptorRegistration` has validated the descriptor, so its credential specs are present.
  for (const spec of input.credentials.specs) {
    if (spec.kinds.includes('api_key') && !KNOWN_VENDORS.has(spec.vendor)) {
      throw new Error(
        `Provider plugin ${registration.id}: no credential delivery rule for ${spec.vendor}`
      );
    }
  }
  return registration;
}
