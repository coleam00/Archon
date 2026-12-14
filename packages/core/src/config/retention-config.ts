/**
 * `retention.days` in `~/.archon/config.yaml`: how long an ended run keeps its files.
 * Read fresh at every retention pass, so a changed window applies to the next pass without
 * a restart.
 */
import { loadGlobalConfig } from './config-loader';

/** Days an ended run keeps its files when `retention.days` is not set. */
export const DEFAULT_RETENTION_DAYS = 14;

/**
 * The retention window in days, or `false` when the operator turned retention off. A
 * broken config throws, naming the file and the key: a pass must not guess a window.
 */
export async function loadRetentionDays(): Promise<number | false> {
  const config = await loadGlobalConfig(true, { readOnly: true });
  return config.retention?.days ?? DEFAULT_RETENTION_DAYS;
}
