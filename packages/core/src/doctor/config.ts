import { join } from 'path';
import type { PluginDiscovery } from '@archon/forge/discovery';
import type { CwdEnvStrip } from '@archon/paths/strip-cwd-env';
import { getPluginsPath } from '@archon/paths';
import { getArchonConfigPath, getArchonHome } from '@archon/paths/archon-paths';
import { describeConfigWarning } from '../config/config-file';
import { inspectConfig } from '../config/config-inspect';
import {
  configuredChatPlugins,
  configuredForgePlugins,
  type ConfiguredPlugin,
} from '../plugins/configured';
import type { CheckResult } from './report';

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
 * Read the config files once each, fresh. Not deduplicated: the loaders log each warning
 * once per process, and this check is where an operator sees all of them every run.
 */
async function inspectConfigFiles(cwd: string | null): Promise<ConfigFilesReport> {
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
 * With `cwd` null, only the global file.
 */
export async function checkConfigFiles(
  cwd: string | null,
  // Injected so tests can drive each branch without config files.
  inspect: (cwd: string | null) => Promise<ConfigFilesReport> = inspectConfigFiles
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

/** The plugins the config names, to follow a check's own message; empty when it names none. */
function listedPlugins(heading: string, entries: readonly ConfiguredPlugin[]): string {
  const named = entries.flatMap(entry =>
    'plugin' in entry ? [`${entry.plugin} (${entry.source}, command ${entry.command})`] : []
  );
  return named.length > 0 ? `; ${heading}: ${named.join(', ')}` : '';
}

/**
 * Report a `forge:` block that every use of the forge would refuse, and each forge plugin that
 * does not work. `discover` is the discovery every forge call depends on, so this check passes
 * only when those calls can find their plugin.
 */
export async function checkForgeConfig(
  env: NodeJS.ProcessEnv,
  discover: () => Promise<Pick<PluginDiscovery, 'unavailable'>>
): Promise<CheckResult> {
  const label = 'Forge config';
  let listed = '';
  try {
    const entries = await configuredForgePlugins(getArchonConfigPath(getArchonHome(env)));
    listed = listedPlugins('plugins from config', entries);
    const { unavailable } = await discover();
    return unavailable.length > 0
      ? {
          label,
          status: 'warn',
          message: `${unavailable.map(({ message }) => message).join('; ')}${listed}`,
        }
      : { label, status: 'pass', message: `valid${listed}` };
  } catch (err) {
    return { label, status: 'fail', message: `${(err as Error).message}${listed}` };
  }
}

/** Report each `chat.plugins` entry the server would refuse before starting it. */
export async function checkChatConfig(env: NodeJS.ProcessEnv): Promise<CheckResult> {
  const label = 'Chat config';
  const home = getArchonHome(env);
  let entries: ConfiguredPlugin[];
  try {
    entries = await configuredChatPlugins(getArchonConfigPath(home), getPluginsPath(home));
  } catch (err) {
    return { label, status: 'fail', message: (err as Error).message };
  }
  const problems = entries.flatMap(entry =>
    'problem' in entry ? [`${entry.source}: ${entry.problem}`] : []
  );
  const listed = listedPlugins('plugins from config, not started', entries);
  return problems.length > 0
    ? { label, status: 'fail', message: `${problems.join('; ')}${listed}` }
    : { label, status: 'pass', message: `valid${listed}` };
}

/**
 * Name the target repo env keys this process stripped at boot, and the install-only and
 * telemetry keys those files name, which Archon leaves to the operator. This is where an operator reads
 * what the env-leak guard does; commands stay silent about it.
 */
export function checkCwdEnvIsolation({
  cwd,
  files,
  keys,
  installKeys,
  telemetryKeys,
}: CwdEnvStrip): CheckResult {
  const label = 'Target repo .env';
  if (files.length === 0) {
    return { label, status: 'skip', message: `no .env keys in ${cwd}` };
  }
  const paths = files.map(file => join(cwd, file)).join(', ');
  const sentences: string[] = [];
  if (keys.length > 0) {
    const count = keys.length === 1 ? '1 key' : `${keys.length} keys`;
    sentences.push(
      `${count} from ${paths} ${keys.length === 1 ? 'is' : 'are'} kept out of runs, so the ` +
        `target repo's secrets cannot reach Archon's processes: ${keys.join(', ')}`
    );
  }
  if (installKeys.length > 0) {
    sentences.push(
      `${installKeys.join(', ')} named in ${paths} only the install env sets; ` +
        "Archon never loads the repo's value"
    );
  }
  if (telemetryKeys.length > 0) {
    sentences.push(
      `${telemetryKeys.join(', ')} named in ${paths} cannot turn telemetry on or choose where ` +
        'it goes; set your own in ~/.archon/.env'
    );
  }
  return { label, status: 'pass', message: sentences.join('. ') };
}
