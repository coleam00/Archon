/**
 * Archon-owned env loader — runs at every entry point AFTER stripCwdEnv().
 *
 * Loads env vars from two archon-owned locations and emits operator-facing log
 * lines naming the exact paths and key counts. Replaces the misleading
 * `[dotenv@17.3.1] injecting env (N) from .env` preamble (see #1302).
 *
 * Load order (later sources win because `override: true`):
 *   1. ~/.archon/.env         — user-scope defaults, apply everywhere
 *   2. <cwd>/.archon/.env     — repo-scope overrides for this project, except the keys
 *                                in INSTALL_ONLY_KEYS, which only the install env sets
 *
 * `<cwd>/.env` is intentionally NOT loaded — it belongs to the user's target
 * repo and is stripped by stripCwdEnv() (see #1302 / #1303 three-path model).
 * Directory ownership (`.archon/`) is the security boundary, not the filename.
 *
 * Logging rules:
 *   - Once both archon-owned files load, `env.cwd_keys_stripped` is logged at debug with
 *     the target repo's env files and key names that stripCwdEnv() removed (names only),
 *     when there is at least one. A failed load exits before it. Nothing prints on stderr
 *     for it; `archon doctor` is where an operator reads it.
 *   - Each `[archon] loaded N keys from …` line prints only when N > 0 AND
 *     the operator has opted into verbose boot output via `ARCHON_VERBOSE_BOOT=1`
 *     or `LOG_LEVEL=debug`/`trace`. Silent by default — these run before
 *     parseArgs() so they would otherwise leak into interactive command output.
 *   - Silent in the common case (no archon-owned env files present).
 *   - Emits to stderr (operator signal) — Pino logger is not yet initialized
 *     at this point in boot.
 *   - Passes `{ quiet: true }` to suppress dotenv's own `[dotenv@17.3.1] …`
 *     output.
 */
import { config, parse } from 'dotenv';
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import {
  ARCHON_HOME_INPUT_KEYS,
  getArchonEnvPath,
  getArchonHome,
  getRepoArchonEnvPath,
} from './home-paths';
import { GITHUB_APP_KEYS } from './github-token-env';
import { applyEnvLogLevel, createLogger } from './logger';
import { readCwdEnvKeys, readEnvFileKeys } from './strip-cwd-env';

/**
 * Shorten a path with `~` when it lives under the current user's home directory.
 * Used only for log rendering — never for filesystem operations.
 */
function displayPath(p: string): string {
  const home = homedir();
  if (p === home) return '~';
  if (p.startsWith(home + '/') || p.startsWith(home + '\\')) {
    return '~' + p.slice(home.length);
  }
  return p;
}

// Verbosity is signaled via env vars because this runs before parseArgs() and Pino.
export function isVerboseBoot(): boolean {
  if (process.env.ARCHON_VERBOSE_BOOT === '1') return true;
  const level = process.env.LOG_LEVEL?.toLowerCase();
  return level === 'debug' || level === 'trace';
}

/**
 * `<ARCHON_HOME>/plugins`: where every plugin kind installs, and where forge discovery
 * and workflow-pack discovery read them. A repository's `.archon/.env` cannot move
 * ARCHON_HOME (see {@link INSTALL_ONLY_KEYS}), so install and every reader agree.
 */
export function getPluginsPath(archonHome: string = getArchonHome()): string {
  return join(archonHome, 'plugins');
}

/**
 * Keys only the install env (the process environment and `~/.archon/.env`) may set: every
 * key in {@link ARCHON_HOME_INPUT_KEYS} (see there for how each one moves the Archon home),
 * PATH, which redirects executable lookup, and the GitHub App keys
 * ({@link GITHUB_APP_KEYS}). Letting a repository set the first two would let it choose
 * which plugins run; a deployment sets the Docker markers in its image or process
 * environment. The App keys are the install's GitHub identity, which CLI runs and server
 * runs must share. A repository's `.archon/.env` that sets one is refused, and so is an
 * Archon checkout a source server or CLI runs from ({@link refuseSourceCheckoutInstallKeys}).
 */
const INSTALL_ONLY_KEYS: readonly string[] = [
  ...ARCHON_HOME_INPUT_KEYS,
  'PATH',
  ...GITHUB_APP_KEYS,
];

/**
 * The files that make up the install's env, in load order: the user scope
 * (`ARCHON_HOME/.env`) and the repo scope (`<cwd>/.archon/.env`). Every reader of
 * which files the install env comes from takes them from here.
 */
export function archonEnvFiles(
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env
): { user: string; repo: string } {
  return { user: getArchonEnvPath(env), repo: getRepoArchonEnvPath(cwd) };
}

/**
 * Load archon-owned env files. Call once, immediately after
 * `@archon/paths/strip-cwd-env-boot` at each entry point.
 *
 * Both loads use `override: true` so:
 *   - `~/.archon/.env` wins over shell-inherited vars (archon intent wins).
 *   - `<cwd>/.archon/.env` wins over `~/.archon/.env` (repo scope wins).
 *
 * A repo-scope file that sets any of {@link INSTALL_ONLY_KEYS} is refused before
 * any of its keys apply.
 *
 * An archon env file that exists but cannot be read (a directory, a permission error) stops the
 * command. A malformed line is not an error: dotenv skips it and loads the rest of the file.
 */
export function loadArchonEnv(
  cwd: string = process.cwd(),
  options: { afterUserLoad?: () => void; env?: NodeJS.ProcessEnv } = {}
): void {
  const env = options.env ?? process.env;
  const logLevelBefore = process.env.LOG_LEVEL;
  const { user: homePath, repo: repoPath } = archonEnvFiles(cwd, env);
  if (existsSync(homePath)) {
    const result = config({ path: homePath, processEnv: env, override: true, quiet: true });
    if (result.error) {
      console.error(`Error loading .env from ${homePath}: ${result.error.message}`);
      console.error('Hint: Check for syntax errors in your .env file.');
      process.exit(1);
    }
    const count = Object.keys(result.parsed ?? {}).length;
    if (count > 0 && isVerboseBoot()) {
      process.stderr.write(`[archon] loaded ${count} keys from ${displayPath(homePath)}\n`);
    }
  }

  options.afterUserLoad?.();

  loadRepoEnv(repoPath, homePath, env);

  // The logger fixed its level before these files loaded; hand it a LOG_LEVEL they set.
  if (process.env.LOG_LEVEL !== logLevelBefore) applyEnvLogLevel();

  // What stripCwdEnv() removed, on every boot that gets this far. Logged here, after the level is final,
  // because the strip runs before the logger may load (LOG_LEVEL can be a stripped key).
  const { files, keys } = readCwdEnvKeys(cwd);
  if (keys.length > 0) createLogger('env').debug({ cwd, files, keys }, 'env.cwd_keys_stripped');
}

/** The install-only keys among `keys`. Windows env names ignore case, so `Path` there is PATH. */
function installOnlyKeysIn(keys: readonly string[]): string[] {
  return keys.filter(key =>
    INSTALL_ONLY_KEYS.includes(process.platform === 'win32' ? key.toUpperCase() : key)
  );
}

/**
 * The message refusing a repository's `.archon/.env` at `repoPath` when its `parsed`
 * content sets any of {@link INSTALL_ONLY_KEYS}, or undefined when it may load. The
 * loader and `archon setup`, which writes that file, apply this one rule.
 */
export function repoScopeRefusal(
  repoPath: string,
  parsed: Record<string, string>,
  homePath: string = getArchonEnvPath()
): string | undefined {
  const refused = installOnlyKeysIn(Object.keys(parsed));
  if (refused.length === 0) return undefined;
  return (
    `${repoPath} sets ${refused.join(', ')}. A repository's .archon/.env cannot set ` +
    `${INSTALL_ONLY_KEYS.join(', ')}; set them in the environment or in ` +
    `${displayPath(homePath)} instead.`
  );
}

function loadRepoEnv(repoPath: string, homePath: string, env: NodeJS.ProcessEnv): void {
  if (existsSync(repoPath)) {
    // Parse without applying, so a refused file changes nothing.
    const result = config({ path: repoPath, processEnv: {}, quiet: true });
    if (result.error) {
      console.error(`Error loading .env from ${repoPath}: ${result.error.message}`);
      console.error('Hint: Check for syntax errors in your .env file.');
      process.exit(1);
    }
    const parsed = result.parsed ?? {};
    const refusal = repoScopeRefusal(repoPath, parsed, homePath);
    if (refusal) {
      console.error(refusal);
      process.exit(1);
    }
    Object.assign(env, parsed);
    const count = Object.keys(parsed).length;
    if (count > 0 && isVerboseBoot()) {
      process.stderr.write(
        `[archon] loaded ${count} keys from ${displayPath(repoPath)} (repo scope, overrides user scope)\n`
      );
    }
  }
}

/**
 * Refuse to start when an env file Bun auto-loads from the Archon checkout a source server
 * or source CLI runs from names an {@link INSTALL_ONLY_KEYS} key, whatever its value. The
 * Archon home and the GitHub App come only from the install env: `bun run dev` starts at
 * the checkout root, where Bun loads these files into the process, so a value there could
 * not be told apart from the operator's own export. Refusing keeps every process value as
 * the operator set it.
 */
export function refuseSourceCheckoutInstallKeys(checkoutDir: string): void {
  const offending = readEnvFileKeys(checkoutDir).flatMap(({ file, keys }) => {
    const named = installOnlyKeysIn(keys);
    return named.length > 0 ? [`${join(checkoutDir, file)} sets ${named.join(', ')}`] : [];
  });
  if (offending.length === 0) return;
  console.error(
    `${offending.join('; ')}. The Archon checkout's env files cannot set ` +
      `${INSTALL_ONLY_KEYS.join(', ')}; move them to ${displayPath(getArchonEnvPath())} ` +
      'or export them in your shell.'
  );
  process.exit(1);
}

/**
 * Fill development settings from the `.env` of the Archon checkout a source server runs
 * from, without overriding values already in `env`. Call before {@link loadArchonEnv}.
 * A checkout whose env files name an install-only key is refused first
 * ({@link refuseSourceCheckoutInstallKeys}), so the fill never supplies one.
 */
export function loadSourceCheckoutEnv(
  checkoutDir: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  refuseSourceCheckoutInstallKeys(checkoutDir);
  const path = join(checkoutDir, '.env');
  const result = config({ path, processEnv: {}, quiet: true });
  if (result.error) {
    console.error(`Failed to load .env from ${path}: ${result.error.message}`);
    console.error('Hint: Copy .env.example to .env and configure your credentials.');
    return;
  }
  for (const [key, value] of Object.entries(result.parsed ?? {})) {
    if (!(key in env)) env[key] = value;
  }
}

function envFileKeyNames(path: string): string[] {
  return existsSync(path) ? Object.keys(parse(readFileSync(path))) : [];
}

/**
 * Names `~/.archon/.env`/`<cwd>/.archon/.env` declare, read fresh from disk rather than
 * from `loadArchonEnv`'s own already-applied result.
 *
 * This is the "Archon supplies this" set the exec env-read checker (see
 * `@archon/workflows`' `exec-input-validation.ts`) treats as configured — deliberately
 * not the process's full ambient environment. `loadArchonEnv` folds both files into
 * `process.env`, which also holds every shell/CI var inherited at process start; a
 * checker that trusted all of `process.env` would stop warning on a genuinely unbound
 * name the moment it happened to collide with one of those, not with anything Archon
 * actually supplies.
 */
export function getArchonEnvNames(cwd: string = process.cwd()): ReadonlySet<string> {
  const { user, repo } = archonEnvFiles(cwd);
  return new Set([...envFileKeyNames(user), ...envFileKeyNames(repo)]);
}
