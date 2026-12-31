/**
 * Archon-owned env loader — runs at every entry point AFTER stripCwdEnv().
 *
 * Loads env vars from two archon-owned locations and emits operator-facing log
 * lines naming the exact paths and key counts. Replaces the misleading
 * `[dotenv@<version>] injected env (N) from .env` preamble (see #1302).
 *
 * Load order (later sources win because `override: true`):
 *   1. ~/.archon/.env         — user-scope defaults, apply everywhere
 *   2. <cwd>/.archon/.env     — repo-scope overrides for this project, except the keys
 *                                in INSTALL_ONLY_KEYS, which only the install env sets, and
 *                                telemetry values that would lift the operator's opt-out or
 *                                choose a host or key, or that Archon sets for itself
 *                                (see telemetry-env.ts).
 *                                When it is the install's own file (cwd is the directory
 *                                holding ARCHON_HOME), there is no repo scope: it loads once,
 *                                as step 1.
 *
 * `<cwd>/.env` is intentionally NOT loaded — it belongs to the user's target
 * repo and is stripped by stripCwdEnv() (see #1302 / #1303 three-path model).
 * Directory ownership (`.archon/`) is the security boundary, not the filename.
 *
 * Logging rules:
 *   - Once both archon-owned files load, `env.cwd_keys_stripped` is logged at debug with
 *     the target repo's env files, the key names stripCwdEnv() removed, and the install-only
 *     and telemetry key names it left to the operator (names only), when there is at least one.
 *     A failed load exits before it. Nothing prints on stderr for it; `archon doctor` is where
 *     an operator reads it.
 *   - `env.repo_telemetry_keys_ignored` is logged at debug with the file and the telemetry key
 *     names of `<cwd>/.archon/.env` that did not apply, when there is at least one.
 *   - Each `[archon] loaded N keys from …` line prints only when N > 0 AND
 *     the operator has opted into verbose boot output via `ARCHON_VERBOSE_BOOT=1`
 *     or `LOG_LEVEL=debug`/`trace`. Silent by default — these run before
 *     parseArgs() so they would otherwise leak into interactive command output.
 *   - Silent in the common case (no archon-owned env files present).
 *   - Emits to stderr (operator signal) — Pino logger is not yet initialized
 *     at this point in boot.
 *   - Passes `{ quiet: true }` to suppress dotenv's own `[dotenv@<version>] …`
 *     output.
 */
import { config, parse } from 'dotenv';
import { existsSync, readFileSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { getArchonEnvPath, getArchonHome, getRepoArchonEnvPath } from './home-paths';
import { INSTALL_ONLY_KEYS, installOnlyKeysIn } from './install-only-keys';
import { applyEnvLogLevel, createLogger } from './logger';
import { readCwdEnvKeys } from './strip-cwd-env';
import { ignoredRepoTelemetryKeys, settledByHomeEnv } from './telemetry-env';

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
 * The files that make up the install's env, in load order: the user scope
 * (`ARCHON_HOME/.env`) and the repo scope (`<cwd>/.archon/.env`). Every reader of
 * which files the install env comes from takes them from here.
 *
 * `repo` is undefined when `<cwd>/.archon/.env` is the install's own file, as it is
 * when the command runs in the directory holding ARCHON_HOME (the user's home, by
 * default): that file is the install's, so it loads once as user scope and the
 * repo-scope refusal never reads it.
 */
export function archonEnvFiles(
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env
): { user: string; repo: string | undefined } {
  const user = getArchonEnvPath(env);
  const repo = getRepoArchonEnvPath(cwd);
  return { user, repo: sameFile(user, repo) ? undefined : repo };
}

// Compared by realpath: the home (macOS /var vs /private/var, a linked ~/.archon) may
// name the file through a link. A missing file is not the other one: it loads nothing.
function sameFile(a: string, b: string): boolean {
  return existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b);
}

/**
 * Load archon-owned env files. Call once, immediately after
 * `@archon/paths/strip-cwd-env-boot` at each entry point.
 *
 * Both files override what `env` already holds, so:
 *   - `~/.archon/.env` wins over shell-inherited vars (archon intent wins).
 *   - `<cwd>/.archon/.env` wins over `~/.archon/.env` (repo scope wins).
 *
 * A repo-scope file that sets any of {@link INSTALL_ONLY_KEYS} is refused before
 * any of its keys apply. Its telemetry values that would lift the operator's opt-out or
 * choose a host or key are left out, and the rest of the file applies
 * (see {@link ignoredRepoTelemetryKeys}).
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
  loadUserEnv(homePath, env);

  options.afterUserLoad?.();

  const ignored = repoPath === undefined ? [] : loadRepoEnv(repoPath, homePath, env);

  // The logger read LOG_LEVEL before these files loaded; hand it a LOG_LEVEL they set.
  if (process.env.LOG_LEVEL !== logLevelBefore) applyEnvLogLevel();

  if (ignored.length > 0) {
    createLogger('env').debug({ file: repoPath, keys: ignored }, 'env.repo_telemetry_keys_ignored');
  }

  // What stripCwdEnv() removed, on every boot that gets this far. Logged here, after the level is final,
  // because the strip runs before the logger may load (LOG_LEVEL can be a stripped key).
  const named = readCwdEnvKeys(cwd);
  if (named.files.length > 0) createLogger('env').debug({ cwd, ...named }, 'env.cwd_keys_stripped');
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

/**
 * Apply the user-scope file at `homePath` to `env`, over what it already holds. Alone, it gives
 * the install's environment without any repository's.
 */
export function loadUserEnv(homePath: string, env: NodeJS.ProcessEnv): void {
  if (!existsSync(homePath)) return;
  const result = config({ path: homePath, processEnv: {}, quiet: true });
  if (result.error) {
    console.error(`Error loading .env from ${homePath}: ${result.error.message}`);
    console.error('Hint: Check for syntax errors in your .env file.');
    process.exit(1);
  }
  const parsed = result.parsed ?? {};
  Object.assign(env, settledByHomeEnv(parsed, env));
  const count = Object.keys(parsed).length;
  if (count > 0 && isVerboseBoot()) {
    process.stderr.write(`[archon] loaded ${count} keys from ${displayPath(homePath)}\n`);
  }
}

/** Apply a repository's `.archon/.env` to `env`. Returns the telemetry keys it left out. */
function loadRepoEnv(repoPath: string, homePath: string, env: NodeJS.ProcessEnv): string[] {
  if (!existsSync(repoPath)) return [];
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
  const ignored = ignoredRepoTelemetryKeys(parsed, env);
  const applied = Object.entries(parsed).filter(([key]) => !ignored.includes(key));
  Object.assign(env, Object.fromEntries(applied));
  if (applied.length > 0 && isVerboseBoot()) {
    process.stderr.write(
      `[archon] loaded ${applied.length} keys from ${displayPath(repoPath)} (repo scope, overrides user scope)\n`
    );
  }
  return ignored;
}

/**
 * Fill development settings from the `.env` of the Archon checkout a source server runs
 * from, without overriding values already in `env`. Call before {@link loadArchonEnv}.
 * Install-only keys never come from here: `strip-cwd-env-boot` has already refused a
 * checkout whose root `.env*` files name one (`refuseCheckoutInstallKeys`).
 */
export function loadSourceCheckoutEnv(
  checkoutDir: string,
  env: NodeJS.ProcessEnv = process.env
): void {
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

function parseEnvFile(path: string): Record<string, string> {
  return existsSync(path) ? parse(readFileSync(path)) : {};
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
 * actually supplies. A repository's telemetry key that the loader leaves out is not supplied.
 */
export function getArchonEnvNames(cwd: string = process.cwd()): ReadonlySet<string> {
  const { user, repo } = archonEnvFiles(cwd);
  const repoEnv = repo ? parseEnvFile(repo) : {};
  const ignored = ignoredRepoTelemetryKeys(repoEnv, process.env);
  return new Set([
    ...Object.keys(parseEnvFile(user)),
    ...Object.keys(repoEnv).filter(key => !ignored.includes(key)),
  ]);
}
