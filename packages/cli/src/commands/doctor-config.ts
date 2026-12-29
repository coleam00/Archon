import { join } from 'path';
import type { CwdEnvStrip } from '@archon/paths/strip-cwd-env';
import { getPluginsPath } from '@archon/paths';
import { getArchonConfigPath, getArchonHome } from '@archon/paths/archon-paths';
import { problemOf, type CheckResult } from './doctor-check';
import {
  configuredChatPlugins,
  configuredForgePlugins,
  type ConfiguredPlugin,
} from './configured-plugins';

/** The config-file view `archon doctor` reports from. */
export interface ConfigFilesReport {
  /** The resolved default assistant, when both files loaded and merged. */
  assistant?: string;
  /** Every ignored key of each file that loaded, as `<file>: <what>`. */
  ignored: string[];
  /** Why a file did not load, or why the files did not merge. */
  errors: Error[];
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
    errors: inspection.errors,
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
    return { label, status: 'fail', ...problemOf(err) };
  }
  const ignored = report.ignored.length > 0 ? `; ignores: ${report.ignored.join('; ')}` : '';
  if (report.errors.length > 0) {
    const problems = report.errors.map(error => problemOf(error));
    return {
      label,
      status: 'fail',
      message: `${problems.map(({ message }) => message).join('; ')}${ignored}`,
      fixes: problems.flatMap(({ fixes }) => fixes),
    };
  }
  if (report.ignored.length > 0) {
    return {
      label,
      status: 'warn',
      message: `valid, but ignores: ${report.ignored.join('; ')}`,
      fixes: [],
    };
  }
  return { label, status: 'pass', message: `valid (default assistant: ${report.assistant})` };
}

async function checkConfiguredPlugins(
  label: string,
  read: () => Promise<ConfiguredPlugin[]>
): Promise<CheckResult> {
  let entries: ConfiguredPlugin[];
  try {
    entries = await read();
  } catch (err) {
    return { label, status: 'fail', ...problemOf(err) };
  }
  const problems = entries.flatMap(entry =>
    'problem' in entry ? [`${entry.source}: ${entry.problem}`] : []
  );
  const named = entries.flatMap(entry =>
    'plugin' in entry ? [`${entry.plugin} (${entry.source}, command ${entry.command})`] : []
  );
  const listed = named.length > 0 ? `; plugins from config, not started: ${named.join(', ')}` : '';
  return problems.length > 0
    ? { label, status: 'fail', message: `${problems.join('; ')}${listed}`, fixes: [] }
    : { label, status: 'pass', message: `valid${listed}` };
}

/** Report a `forge:` block that every use of the forge would refuse, with the same error. */
export function checkForgeConfig(env: NodeJS.ProcessEnv): Promise<CheckResult> {
  return checkConfiguredPlugins('Forge config', () =>
    configuredForgePlugins(getArchonConfigPath(getArchonHome(env)))
  );
}

/** Report each `chat.plugins` entry the server would refuse before starting it. */
export function checkChatConfig(env: NodeJS.ProcessEnv): Promise<CheckResult> {
  const home = getArchonHome(env);
  return checkConfiguredPlugins('Chat config', () =>
    configuredChatPlugins(getArchonConfigPath(home), getPluginsPath(home))
  );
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
    return { label, status: 'skip', message: `no .env keys in ${cwd}`, fixes: [] };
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
