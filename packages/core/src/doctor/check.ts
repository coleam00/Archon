import { createLogger } from '@archon/paths';
import { loadConfig } from '../config/config-loader';
import type { MergedConfig } from '../config/config-types';

let cachedLog: ReturnType<typeof createLogger> | undefined;
export function doctorLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('doctor');
  return cachedLog;
}

/** The config a run in `cwd` gets, or the install's own (null: no project's file is read). */
export function loadMergedConfig(cwd: string | null): Promise<MergedConfig> {
  return loadConfig(cwd ?? undefined);
}
