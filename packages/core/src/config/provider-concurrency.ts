/**
 * Install-wide provider concurrency caps (`concurrency.providers.<id>` and Pi
 * `assistants.pi.maxConcurrent` in `~/.archon/config.yaml`), read fresh at every provider
 * attempt through `readConcurrencyConfig`. The file schema checks each cap's value;
 * `providerCapsOf` adds what only the host knows, whether a provider is registered, which a
 * settings write also checks so it cannot save caps that admission then refuses.
 */
import { getArchonConfigPath } from '@archon/paths';
import { isRegisteredProvider } from '@archon/providers';
import { configSchemas as piConfigSchemas } from '@archon/providers/pi/config';
import { ConcurrencyConfigError, readConcurrencyConfig } from './concurrency-config';
import type { GlobalConfig } from './config-types';
import { InvalidConfigError } from './config-validation';

const REFUSED = 'Provider attempts';

/**
 * Caps keyed by provider registration ID, with Pi's `maxConcurrent` folded in as the lower
 * of the two, and the config keys whose provider ID no registered provider owns.
 */
export function providerCapsOf(
  config: GlobalConfig,
  configPath: string
): {
  caps: Map<string, number>;
  unknownKeys: string[];
} {
  const providers = config.concurrency?.providers ?? {};
  const caps = new Map(Object.entries(providers));
  const piCap = piMaxConcurrent(config, configPath);
  if (piCap !== undefined) caps.set('pi', Math.min(caps.get('pi') ?? piCap, piCap));
  const unknownKeys = [...caps.keys()]
    .filter(id => !isRegisteredProvider(id))
    .flatMap(id => [
      ...(Object.hasOwn(providers, id) ? [`concurrency.providers.${id}`] : []),
      ...(id === 'pi' && piCap !== undefined ? ['assistants.pi.maxConcurrent'] : []),
    ]);
  return { caps, unknownKeys };
}

/**
 * Pi's cap, checked by Pi's own install schema field. The file schema checks a provider's
 * block only while the provider is registered, but admission reads this cap either way, so
 * it must not pass a value Pi would refuse.
 */
function piMaxConcurrent(config: GlobalConfig, configPath: string): number | undefined {
  const pi: unknown = config.assistants?.pi;
  if (typeof pi !== 'object' || pi === null || !Object.hasOwn(pi, 'maxConcurrent')) {
    return undefined;
  }
  const result = piConfigSchemas.install.shape.maxConcurrent.safeParse(
    (pi as { maxConcurrent: unknown }).maxConcurrent
  );
  if (!result.success) {
    const reason = result.error.issues.map(issue => issue.message).join('; ');
    throw new InvalidConfigError(
      'Invalid assistants config',
      configPath,
      `assistants.pi.maxConcurrent: ${reason}`
    );
  }
  return result.data;
}

export function unknownProvidersDetail(unknownKeys: readonly string[]): string {
  return `${unknownKeys.join(', ')}: names no registered provider`;
}

/** Caps keyed by provider registration ID. An absent provider is unlimited. */
export async function loadProviderConcurrencyCaps(): Promise<ReadonlyMap<string, number>> {
  const { caps, unknownKeys } = providerCapsOf(
    await readConcurrencyConfig(REFUSED),
    getArchonConfigPath()
  );
  if (unknownKeys.length > 0) {
    throw new ConcurrencyConfigError(
      getArchonConfigPath(),
      unknownProvidersDetail(unknownKeys),
      REFUSED
    );
  }
  return caps;
}
