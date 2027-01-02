/**
 * The concurrency numbers in `~/.archon/config.yaml`: provider caps
 * (`provider-concurrency.ts`), resource capacities (`concurrency.resources.<resource>`), how many
 * items may be in work on a resource (`concurrency.items.<resource>`) and the install's run limit
 * (`concurrency.runs`).
 *
 * Read fresh at every provider attempt and every admission, so changing a number takes effect
 * for the next admission without a restart. An admission reads the file before it takes the
 * admission lock (`loadAdmissionConfig`) and checks it is unchanged once the lock is granted
 * (`checkedAdmissionConfig`), so a number written while the admission waited for the lock still
 * decides it, and the lock is held across file I/O only when the file did change. A broken file
 * or value throws, naming the file, the key and what each caller refuses: a limit that silently
 * disappeared would let an operator's limit fail open.
 */
import { statSync } from 'node:fs';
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
  const read = await readAdmissionConfigFile();
  if ('detail' in read) throw new ConcurrencyConfigError(read.configPath, read.detail, refused);
  return read.config;
}

async function readAdmissionConfigFile(): Promise<
  { config: GlobalConfig } | { configPath: string; detail: string }
> {
  const configPath = getArchonConfigPath();
  try {
    const read = await readConfigFileAt(configPath, 'global');
    if (read) logConfigWarnings(configPath, 'global', read.warnings);
    return { config: read?.config ?? {} };
  } catch (error) {
    const detail =
      error instanceof InvalidConfigError || error instanceof ConfigParseError
        ? error.summary
        : (error as Error).message;
    return { configPath, detail };
  }
}

/**
 * The numbers one admission decides with, read once. A broken file is thrown where a number is
 * used, refusing what that number governs, as a read at that point would.
 */
export interface AdmissionConfig {
  /** How many run trees the install executes at once; undefined when no limit is set. */
  runLimit(): number | undefined;
  /** Resource capacities keyed by resource name. They win over any capacity a start declares. */
  resourceCapacities(): ReadonlyMap<string, number>;
  /** How many items may be in work at the same time, keyed by resource name. */
  itemLimits(): ReadonlyMap<string, number>;
  /** The file as it was read (`fileStamp`), for `checkedAdmissionConfig`. */
  readonly stamp: string | undefined;
}

export async function loadAdmissionConfig(): Promise<AdmissionConfig> {
  // Stamped before the read, so a write between the two reads as a change at the next check.
  const stamp = fileStamp(getArchonConfigPath());
  const read = await readAdmissionConfigFile();
  const concurrency = (refused: string) => {
    if ('detail' in read) throw new ConcurrencyConfigError(read.configPath, read.detail, refused);
    return read.config.concurrency;
  };
  return {
    runLimit: () => concurrency('Run admissions')?.runs,
    resourceCapacities: () =>
      new Map(Object.entries(concurrency('Resource admissions')?.resources ?? {})),
    itemLimits: () => new Map(Object.entries(concurrency('Resource admissions')?.items ?? {})),
    stamp,
  };
}

/**
 * `read` while the file is as it was when `read` was read, else the file read again. Called
 * once the admission lock is granted: the check is one synchronous stat, so the lock is not
 * held across an event-loop turn unless the file changed.
 */
export async function checkedAdmissionConfig(read: AdmissionConfig): Promise<AdmissionConfig> {
  const stamp = fileStamp(getArchonConfigPath());
  return stamp !== undefined && stamp === read.stamp ? read : loadAdmissionConfig();
}

/**
 * What identifies one version of the file: path, inode, size and modification time, or that it
 * is absent. Undefined when the file cannot be inspected, which every check reads as a change.
 */
function fileStamp(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true });
    return `${path}\0${String(stat.ino)}\0${String(stat.size)}\0${String(stat.mtimeNs)}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? `${path}\0absent` : undefined;
  }
}

/** `AdmissionConfig.resourceCapacities`, read now. */
export async function loadResourceCapacities(): Promise<ReadonlyMap<string, number>> {
  return (await loadAdmissionConfig()).resourceCapacities();
}

/** `AdmissionConfig.itemLimits`, read now. */
export async function loadItemLimits(): Promise<ReadonlyMap<string, number>> {
  return (await loadAdmissionConfig()).itemLimits();
}

/** `AdmissionConfig.runLimit`, read now. */
export async function loadRunLimit(): Promise<number | undefined> {
  return (await loadAdmissionConfig()).runLimit();
}
