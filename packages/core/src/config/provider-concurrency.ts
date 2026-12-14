/**
 * Install-wide provider concurrency caps (`concurrency.providers.<id>` and Pi
 * `assistants.pi.maxConcurrent` in `~/.archon/config.yaml`), read fresh at every provider
 * attempt through `readConcurrencyConfig`. The file schema checks each cap's value;
 * `providerCapsOf` adds what only the host knows, whether a provider is registered, which a
 * settings write also checks so it cannot save caps that admission then refuses.
 */
import { getArchonConfigPath } from '@archon/paths';
import { isRegisteredProvider } from '@archon/providers';
import { ConcurrencyConfigError, readConcurrencyConfig } from './concurrency-config';
import type { GlobalConfig } from './config-types';

const REFUSED = 'Provider attempts';

/**
 * Caps keyed by provider registration ID, with Pi's `maxConcurrent` folded in as the lower
 * of the two, and the config keys whose provider ID no registered provider owns.
 */
export function providerCapsOf(config: GlobalConfig): {
  caps: Map<string, number>;
  unknownKeys: string[];
} {
  const providers = config.concurrency?.providers ?? {};
  const caps = new Map(Object.entries(providers));
  // The file reader refuses a present cap that is not a positive integer, whether or not Pi is
  // registered, so anything but a number here is an absent cap.
  const configuredPiCap = config.assistants?.pi?.maxConcurrent;
  const piCap = typeof configuredPiCap === 'number' ? configuredPiCap : undefined;
  if (piCap !== undefined) caps.set('pi', Math.min(caps.get('pi') ?? piCap, piCap));
  const unknownKeys = [...caps.keys()]
    .filter(id => !isRegisteredProvider(id))
    .flatMap(id => [
      ...(Object.hasOwn(providers, id) ? [`concurrency.providers.${id}`] : []),
      ...(id === 'pi' && piCap !== undefined ? ['assistants.pi.maxConcurrent'] : []),
    ]);
  return { caps, unknownKeys };
}

export function unknownProvidersDetail(unknownKeys: readonly string[]): string {
  return `${unknownKeys.join(', ')}: names no registered provider`;
}

/** Caps keyed by provider registration ID. An absent provider is unlimited. */
export async function loadProviderConcurrencyCaps(): Promise<ReadonlyMap<string, number>> {
  const { caps, unknownKeys } = providerCapsOf(await readConcurrencyConfig(REFUSED));
  if (unknownKeys.length > 0) {
    throw new ConcurrencyConfigError(
      getArchonConfigPath(),
      unknownProvidersDetail(unknownKeys),
      REFUSED
    );
  }
  return caps;
}
