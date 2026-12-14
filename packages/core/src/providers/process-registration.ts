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
  return descriptorRegistration(
    input,
    descriptor => new ProcessAgentProvider(descriptor, argv, origin),
    descriptor => {
      for (const spec of descriptor.credentials.specs) {
        if (spec.kinds.includes('api_key') && !KNOWN_VENDORS.has(spec.vendor)) {
          throw new Error(
            `Provider plugin ${descriptor.id}: no credential delivery rule for ${spec.vendor}`
          );
        }
      }
    }
  );
}
