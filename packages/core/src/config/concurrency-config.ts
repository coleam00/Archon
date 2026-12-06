/**
 * The concurrency numbers in `~/.archon/config.yaml`: provider caps
 * (`provider-concurrency.ts`), resource capacities (`concurrency.resources.<resource>`) and
 * the install's run limit (`concurrency.runs`).
 *
 * Read fresh at every provider attempt and every resource admission, so changing a number
 * takes effect for the next admission without a restart. A broken file or value throws, naming
 * the file, the key and what each caller refuses: a limit that silently disappeared would let
 * an operator's limit fail open.
 */
import { getArchonConfigPath } from '@archon/paths/archon-paths';
import { ConcurrencyConfigError } from '@archon/workflows/store';
import { logConfigWarnings, readConfigFileAt } from './config-file';
import type { GlobalConfig } from './config-types';
import { ConfigParseError, InvalidConfigError } from './config-validation';

export { ConcurrencyConfigError };

/**
 * The install config through its schema, or `{}` when there is none. `refused` names what
 * the caller refuses while the file is broken.
 */
export async function readConcurrencyConfig(refused: string): Promise<GlobalConfig> {
  const configPath = getArchonConfigPath();
  try {
    const read = await readConfigFileAt(configPath, 'global');
    if (read) logConfigWarnings(configPath, 'global', read.warnings);
    return read?.config ?? {};
  } catch (error) {
    const detail =
      error instanceof InvalidConfigError || error instanceof ConfigParseError
        ? error.summary
        : (error as Error).message;
    throw new ConcurrencyConfigError(configPath, detail, refused);
  }
}

/** Resource capacities keyed by resource name. They win over any capacity a start declares. */
export async function loadResourceCapacities(): Promise<ReadonlyMap<string, number>> {
  const config = await readConcurrencyConfig('Resource admissions');
  return new Map(Object.entries(config.concurrency?.resources ?? {}));
}

/** How many run trees the install executes at once; undefined when no limit is set. */
export async function loadRunLimit(): Promise<number | undefined> {
  return (await readConcurrencyConfig('Run admissions')).concurrency?.runs;
}
