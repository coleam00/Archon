/**
 * The keys only the install env may set, and the boot checks that keep the Archon checkout
 * a source run starts from, and the target repo env files Bun may autoload, from setting
 * them.
 *
 * Imports no logger, directly or through another module: `strip-cwd-env-boot` runs this
 * before anything reads LOG_LEVEL.
 */
import { config } from 'dotenv';
import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { BUNDLED_IS_BINARY } from './bundled-build';
import { GITHUB_APP_KEYS } from './github-token-env';
import { ARCHON_HOME_INPUT_KEYS } from './home-input-keys';
import type { CwdEnvStrip } from './strip-cwd-env';

/**
 * Keys only the install env (the process environment and `ARCHON_HOME/.env`) may set: every
 * key in {@link ARCHON_HOME_INPUT_KEYS} (see there for how each one moves the Archon home),
 * PATH, which redirects executable lookup, and the GitHub App keys
 * ({@link GITHUB_APP_KEYS}). Letting a repository set the first two would let it choose
 * which plugins run; a deployment sets the Docker markers in its image or process
 * environment. The App keys are the install's GitHub identity, which CLI runs and server
 * runs must share. A repository's `.archon/.env` that sets one is refused by the env loader,
 * and an env file at the source checkout root by {@link refuseCheckoutInstallKeys}.
 */
export const INSTALL_ONLY_KEYS: readonly string[] = [
  ...ARCHON_HOME_INPUT_KEYS,
  'PATH',
  ...GITHUB_APP_KEYS,
];

/** Windows env names ignore case, so `Path` there is PATH. */
export const envKeyName = (key: string): string =>
  process.platform === 'win32' ? key.toUpperCase() : key;

/** The install-only keys among `keys`. */
export function installOnlyKeysIn(keys: readonly string[]): string[] {
  return keys.filter(key => INSTALL_ONLY_KEYS.includes(envKeyName(key)));
}

/** Whether `keys` names one of {@link ARCHON_HOME_INPUT_KEYS}. */
export function namesHomeInput(keys: readonly string[]): boolean {
  return keys.some(key => (ARCHON_HOME_INPUT_KEYS as readonly string[]).includes(envKeyName(key)));
}

/**
 * Stop a source run whose Archon checkout has a file at its root whose name starts with `.env` that
 * names an install-only key, whatever its value. Every such file present counts, not a
 * list of what Bun autoloads (`.envrc` and any other `.env*` name count too): Bun picks its files by NODE_ENV and version, and has already
 * put their values into the process when this runs. An unreadable file stops the run too,
 * since it may hold one. Nothing is deleted from the process.
 *
 * The remedy names no resolved path: ARCHON_HOME may at this point hold the refused file's
 * own value.
 */
export function refuseCheckoutInstallKeys(checkoutRoot: string): void {
  const envFiles = readdirSync(checkoutRoot)
    .filter(name => name.startsWith('.env'))
    .map(name => join(checkoutRoot, name))
    .filter(path => statSync(path).isFile())
    .sort();
  const offending: string[] = [];
  for (const path of envFiles) {
    const result = config({ path, processEnv: {}, quiet: true });
    if (result.error) {
      console.error(`Cannot read ${path}: ${result.error.message}`);
      process.exit(1);
    }
    const named = installOnlyKeysIn(Object.keys(result.parsed ?? {}));
    if (named.length > 0) offending.push(`${path} sets ${named.join(', ')}.`);
  }
  if (offending.length === 0) return;
  console.error(
    `${offending.join('\n')}\nThe Archon checkout's env files cannot set ` +
      `${INSTALL_ONLY_KEYS.join(', ')}; move them to your install env (ARCHON_HOME/.env, ` +
      '~/.archon/.env unless ARCHON_HOME is set) or export them in your shell.'
  );
  process.exit(1);
}

/**
 * Whether Bun may have loaded the cwd env files into this process before any code ran. The
 * compiled binary is built without dotenv autoload, and `--no-env-file` (on the command line
 * or in the source CLI's shebang) turns it off. Otherwise it may have: Bun picks its files by
 * NODE_ENV and version. When it did not, an install-only key in process.env cannot have come
 * from those files; when it did, Bun's autoload never overrides an inherited value, so the
 * key is the repo's only when nothing was exported, which this process cannot tell. The same
 * holds for the telemetry keys (see `stripCwdEnv`).
 */
export function mayHaveAutoloadedCwdEnv(): boolean {
  return !BUNDLED_IS_BINARY && !process.execArgv.includes('--no-env-file');
}

/**
 * Stop a process in which Bun may have loaded install-only keys from the target repo env
 * files that `strip` read: it cannot tell the operator's exported value from the repo's, and
 * deleting the key would drop an export while keeping it would let the repo choose the
 * install. Nothing is deleted from the process.
 *
 * Like {@link refuseCheckoutInstallKeys}, the message names no resolved home path.
 */
export function refuseAutoloadedInstallKeys({ cwd, files, installKeys }: CwdEnvStrip): void {
  if (installKeys.length === 0 || !mayHaveAutoloadedCwdEnv()) return;
  console.error(
    `Target repo env files ${files.map(file => join(cwd, file)).join(', ')} name ` +
      `${installKeys.join(', ')}. ` +
      'Bun loaded these files into Archon at launch, so Archon cannot tell a value you ' +
      "exported from the repository's. Start this entry with `bun --no-env-file ...`, or use " +
      'the `archon` command or `archon serve`, which already do.'
  );
  process.exit(1);
}
