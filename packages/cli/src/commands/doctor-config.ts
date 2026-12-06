import { join } from 'path';
import type { MergedConfig } from '@archon/core';
import type { CwdEnvStrip } from '@archon/paths/strip-cwd-env';
import { loadMergedConfig, type CheckResult } from './doctor-check';

/**
 * Every unknown or misplaced key in the global and repository config files, as
 * `<file>: <what>`. Not deduplicated: the loaders log each warning once per process, and
 * this check is where an operator sees all of them.
 */
async function readConfigWarnings(cwd: string): Promise<string[]> {
  // Lazy import, as loadMergedConfig does, so doctor loads core only for this check.
  const { describeConfigWarning, readConfigFileAt } = await import(
    '@archon/core/config/config-file'
  );
  const { getArchonConfigPath } = await import('@archon/paths');
  const files = [
    [getArchonConfigPath(), 'global'],
    [join(cwd, '.archon', 'config.yaml'), 'repo'],
  ] as const;
  const lines: string[] = [];
  for (const [path, scope] of files) {
    const read = await readConfigFileAt(path, scope);
    for (const warning of read?.warnings ?? []) {
      lines.push(`${path}: ${describeConfigWarning(warning, scope)}`);
    }
  }
  return lines;
}

/**
 * Report whether the global and repository `.archon/config.yaml` actually load, and every
 * key in them that no reader uses.
 */
export async function checkConfigFiles(
  cwd: string = process.cwd(),
  // Injected so tests can drive each branch without the dynamic @archon/core
  // import or a config file on disk.
  load: (cwd: string) => Promise<Pick<MergedConfig, 'assistant'>> = loadMergedConfig,
  warnings: (cwd: string) => Promise<string[]> = readConfigWarnings
): Promise<CheckResult> {
  const label = 'Config files';
  try {
    const config = await load(cwd);
    const ignored = await warnings(cwd);
    if (ignored.length > 0) {
      return { label, status: 'warn', message: `valid, but ignores: ${ignored.join('; ')}` };
    }
    return { label, status: 'pass', message: `valid (default assistant: ${config.assistant})` };
  } catch (err) {
    return { label, status: 'fail', message: (err as Error).message };
  }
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
