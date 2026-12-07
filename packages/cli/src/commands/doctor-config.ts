import { join } from 'path';
import type { CwdEnvStrip } from '@archon/paths/strip-cwd-env';
import type { CheckResult } from './doctor-check';

/** The config-file view `archon doctor` reports from. */
export interface ConfigFilesReport {
  /** The resolved default assistant, when both files loaded and merged. */
  assistant?: string;
  /** Every ignored key of each file that loaded, as `<file>: <what>`. */
  ignored: string[];
  /** Why a file did not load, or why the files did not merge. */
  errors: string[];
}

/**
 * Read both config files once each, fresh. Not deduplicated: the loaders log each warning
 * once per process, and this check is where an operator sees all of them every run.
 */
async function inspectConfigFiles(cwd: string): Promise<ConfigFilesReport> {
  // Lazy import so doctor loads core only for this check.
  const [{ inspectConfig }, { describeConfigWarning }] = await Promise.all([
    import('@archon/core/config/config-inspect'),
    import('@archon/core/config/config-file'),
  ]);
  const inspection = await inspectConfig(cwd);
  return {
    ...(inspection.config ? { assistant: inspection.config.assistant } : {}),
    ignored: inspection.files.flatMap(({ configPath, scope, warnings }) =>
      warnings.map(warning => `${configPath}: ${describeConfigWarning(warning, scope)}`)
    ),
    errors: inspection.errors.map(error => error.message),
  };
}

/**
 * Report whether the global and repository `.archon/config.yaml` load, and every key in
 * them that no reader uses, including the keys of a file that loaded when the other did not.
 */
export async function checkConfigFiles(
  cwd: string = process.cwd(),
  // Injected so tests can drive each branch without the dynamic @archon/core import.
  inspect: (cwd: string) => Promise<ConfigFilesReport> = inspectConfigFiles
): Promise<CheckResult> {
  const label = 'Config files';
  let report: ConfigFilesReport;
  try {
    report = await inspect(cwd);
  } catch (err) {
    return { label, status: 'fail', message: (err as Error).message };
  }
  const ignored = report.ignored.length > 0 ? `; ignores: ${report.ignored.join('; ')}` : '';
  if (report.errors.length > 0) {
    return { label, status: 'fail', message: `${report.errors.join('; ')}${ignored}` };
  }
  if (report.ignored.length > 0) {
    return { label, status: 'warn', message: `valid, but ignores: ${report.ignored.join('; ')}` };
  }
  return { label, status: 'pass', message: `valid (default assistant: ${report.assistant})` };
}

/** Report a `forge:` block that every use of the forge would refuse, with the same error. */
export async function checkForgeConfig(env: NodeJS.ProcessEnv): Promise<CheckResult> {
  const label = 'Forge config';
  const [{ hostForgeDiscovery }, { readForgeBlock }] = await Promise.all([
    import('@archon/forge/host-plugins'),
    import('@archon/core/config/config-file'),
  ]);
  try {
    await hostForgeDiscovery(env, { readConfig: readForgeBlock });
  } catch (err) {
    return { label, status: 'fail', message: (err as Error).message };
  }
  return { label, status: 'pass', message: 'valid' };
}

/**
 * Name the target repo env keys this process stripped at boot. This is where an operator
 * reads what the env-leak guard does; commands stay silent about it.
 */
export function checkCwdEnvIsolation({ cwd, files, keys }: CwdEnvStrip): CheckResult {
  const label = 'Target repo .env';
  if (keys.length === 0) return { label, status: 'skip', message: `no .env keys in ${cwd}` };
  const paths = files.map(file => join(cwd, file)).join(', ');
  const count = keys.length === 1 ? '1 key' : `${keys.length} keys`;
  return {
    label,
    status: 'pass',
    message:
      `${count} from ${paths} ${keys.length === 1 ? 'is' : 'are'} kept out of runs, so the ` +
      `target repo's secrets cannot reach Archon's processes: ${keys.join(', ')}`,
  };
}
