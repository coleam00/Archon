/**
 * Cleans process.env at startup — BEFORE any module reads env at init time
 * (notably `@archon/paths/logger` which reads `LOG_LEVEL` during module load).
 *
 * Two concerns handled in one pass:
 *
 * 1. CWD .env isolation: every key named in the target project's .env /
 *    .env.local / .env.development / .env.production is removed, regardless
 *    of its value or source (including shell exports and direnv). A leaked
 *    ANTHROPIC_API_KEY can override Claude subscription auth and incur API
 *    billing; other project keys can override Archon's defaults/environment.
 *    Install credentials belong in ~/.archon/.env, loaded after this strip.
 *    The exception is an install-only key (see INSTALL_ONLY_KEYS): it is never
 *    removed, because its value here is the install env's. The boot refuses a
 *    process in which Bun may have loaded it from these files
 *    (see refuseAutoloadedInstallKeys), so deleting it could only drop the
 *    operator's exported ARCHON_HOME, PATH or GitHub App identity.
 *    A telemetry key (see telemetry-env.ts) is not removed for being named either: that
 *    would let a repository undo an exported opt-out or drop the operator's own host. It is
 *    removed when its value may be the files' own (Bun, direnv or a sourced file put it
 *    there), except a value that opts out. direnv exports into subdirectories too, so for
 *    these keys alone the env files of every directory above are compared as well.
 *
 * 2. Nested Claude Code session markers: When archon is launched from inside a
 *    Claude Code terminal, the parent shell exports CLAUDECODE=1 and several
 *    CLAUDE_CODE_* markers. The Claude Agent SDK leaks process.env into the
 *    spawned child regardless of the explicit `env` option
 *    (see coleam00/Archon#1097), so the only way to prevent the nested-session
 *    deadlock is to delete the markers from process.env at the entry point.
 *    CLAUDE_CODE_OAUTH_TOKEN and every CLAUDE_CODE_USE_* key are kept. `bun test`
 *    never runs this boot, so scripts/test-preload.ts blanks the same keys
 *    (see nestedSessionMarkerKeys).
 */
import { config } from 'dotenv';
import { existsSync, realpathSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { getArchonHome } from './archon-home';
import { installOnlyKeysIn, mayHaveAutoloadedCwdEnv, namesHomeInput } from './install-only-keys';
import { dropRepoTelemetryKeys, telemetryKeysIn } from './telemetry-env';

/** Project env filenames parsed for key-name isolation. */
const BUN_AUTO_LOADED_ENV_FILES = ['.env', '.env.local', '.env.development', '.env.production'];

/** The key names the target repo env files in `cwd` name, split by what the boot does with them. Names only, never values. */
export interface CwdEnvKeys {
  files: string[];
  /** Removed from process.env by stripCwdEnv(), whatever their source. */
  keys: string[];
  /** Install-only keys the files name; never removed, and never loaded from the files. */
  installKeys: string[];
  /** Telemetry keys the files name; a repository's value never turns telemetry on or moves it. */
  telemetryKeys: string[];
}

/** What stripCwdEnv() found in `cwd`. */
export interface CwdEnvStrip extends CwdEnvKeys {
  cwd: string;
}

/**
 * Strip every key named in CWD .env files, whatever its value or source, except the
 * install-only and telemetry keys, and nested Claude Code session markers from process.env.
 * Keys in ~/.archon/.env (loaded afterward by each entry point) are unaffected.
 * Safe to call even when no CWD .env files exist.
 *
 * A telemetry value that may come from these files, or from the same files in a directory above,
 * stays only if it opts out with a variable that is not Archon's own, and losing one turns telemetry off (see
 * {@link dropRepoTelemetryKeys}).
 *
 * Returns the names in the files, never values: loadArchonEnv logs them at debug, and
 * `archon doctor` shows them. It prints only when Bun may have loaded a telemetry
 * value that is removed.
 */
export function stripCwdEnv(cwd: string = process.cwd()): CwdEnvStrip {
  const envFiles = readCwdEnvFiles(cwd);
  const named = cwdEnvKeys(envFiles);
  for (const key of named.keys) {
    Reflect.deleteProperty(process.env, key);
  }
  stripRepoTelemetry(cwd, named, envFiles);

  stripNestedSessionMarkers();
  stripDebuggerEnv();
  return { cwd, ...named };
}

function stripRepoTelemetry(cwd: string, named: CwdEnvKeys, envFiles: CwdEnvFile[]): void {
  if (mayHaveAutoloadedCwdEnv()) dropAutoloadedTelemetry(cwd, named);
  dropExportedTelemetry(cwd, envFiles);
}

/**
 * Bun expands `${VAR}`, so after an autoload the values cannot be compared: every telemetry key
 * the files in `cwd` name may be the repository's. Bun loads no other directory's files.
 */
function dropAutoloadedTelemetry(cwd: string, named: CwdEnvKeys): void {
  const dropped = dropRepoTelemetryKeys(named.telemetryKeys, process.env);
  if (dropped.length === 0) return;
  process.stderr.write(
    '[archon] Telemetry is off unless ARCHON_HOME/.env (~/.archon/.env by default) sets your ' +
      `own value, which for a host is POSTHOG_API_KEY: ${named.files.map(file => join(cwd, file)).join(', ')} name ` +
      `${dropped.join(', ')}, and Bun loaded these files at launch, so Archon cannot tell your ` +
      "value from the repository's. Start this entry with `bun --no-env-file ...`.\n"
  );
}

/**
 * Drop the exported telemetry values that may come from the env files in `cwd` or in any
 * directory above it, up to the filesystem root: the file can sit above the repository's own root.
 * Without a telemetry variable in the environment there is nothing to compare, and nothing above
 * `cwd` is read.
 */
function dropExportedTelemetry(cwd: string, cwdFiles: CwdEnvFile[]): void {
  if (telemetryKeysIn(Object.keys(process.env)).length === 0) return;
  const envFiles = [...cwdFiles, ...directoriesAbove(cwd).flatMap(readCwdEnvFiles)];
  const suspect = cwdEnvKeys(envFiles).telemetryKeys.filter(key =>
    envFiles.some(({ parsed }) => mayBeFileValue(parsed[key], process.env[key]))
  );
  dropRepoTelemetryKeys(suspect, process.env);
}

function directoriesAbove(directory: string): string[] {
  const parent = dirname(resolve(directory));
  return parent === resolve(directory) ? [] : [parent, ...directoriesAbove(parent)];
}

/**
 * Whether the exported `value` may come from an env file that holds `fileValue`, as direnv or a
 * shell that sourced the file leaves it. Both expand `$`, so such a file value matches anything.
 */
function mayBeFileValue(fileValue: string | undefined, value: string | undefined): boolean {
  return fileValue !== undefined && (fileValue === value || fileValue.includes('$'));
}

/**
 * The keys in `env` that describe the Claude Code session Archon was started from, not the
 * user's provider setup. Pattern-matched (not hardcoded) so new CLAUDE_CODE_* markers added
 * by future Claude Code versions are automatically handled.
 *
 * CLAUDE_CODE_USE_* is kept by prefix: it holds the operator's choice of Claude backend, and a
 * new selector needs no edit here. A few other Claude Code switches share the prefix, such as
 * CLAUDE_CODE_USE_POWERSHELL_TOOL, and are kept with them. CLAUDE_CODE_API_KEY_HELPER_FD and
 * CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR are credential inputs but still count as markers:
 * a descriptor number from a parent process means nothing in this one.
 */
export function nestedSessionMarkerKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.keys(env).filter(
    key =>
      key === 'CLAUDECODE' ||
      (key.startsWith('CLAUDE_CODE_') &&
        key !== 'CLAUDE_CODE_OAUTH_TOKEN' &&
        !key.startsWith('CLAUDE_CODE_USE_'))
  );
}

function stripNestedSessionMarkers(): void {
  // Deleted, not blanked: the Claude Agent SDK fills some of these (CLAUDE_CODE_ENTRYPOINT)
  // only when they are absent.
  for (const key of nestedSessionMarkerKeys()) {
    Reflect.deleteProperty(process.env, key);
  }
}

function stripDebuggerEnv(): void {
  // Strip debugger vars that crash Claude Code subprocesses
  // See: https://github.com/anthropics/claude-code/issues/4619
  Reflect.deleteProperty(process.env, 'NODE_OPTIONS');
  Reflect.deleteProperty(process.env, 'VSCODE_INSPECTOR_OPTIONS');
  // Bun inspector vars (BUN_INSPECT, BUN_INSPECT_NOTIFY, ...) injected by IDE
  // debuggers (e.g. PyCharm's Bun plugin) make every spawned bun subprocess try
  // to bind the parent's debug socket → EADDRINUSE crash loop (see #2030).
  // Bun read these before user code ran, so deleting them here never detaches
  // the CURRENT process from its debugger — it only stops the leak into children.
  // Pattern-matched so future BUN_INSPECT_* additions are covered too.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('BUN_INSPECT')) {
      Reflect.deleteProperty(process.env, key);
    }
  }
}

/**
 * The env files in `cwd` that name keys, and the sorted key names split into install-only
 * keys, telemetry keys and the rest; never values. The single source for what the guard strips:
 * stripCwdEnv() and loadArchonEnv's debug record read it.
 *
 * When `cwd` is the Archon home (the OS schedules start their jobs there), its `.env` is
 * the install env, which loadArchonEnv loads as Archon's own, not a target repo's file, so
 * it is left out (see {@link isInstallEnvFile}).
 */
export function readCwdEnvKeys(cwd: string): CwdEnvKeys {
  return cwdEnvKeys(readCwdEnvFiles(cwd));
}

function cwdEnvKeys(envFiles: CwdEnvFile[]): CwdEnvKeys {
  const all = [...new Set(envFiles.flatMap(({ parsed }) => Object.keys(parsed)))].sort();
  const installKeys = installOnlyKeysIn(all);
  const telemetryKeys = telemetryKeysIn(all);
  const keys = all.filter(key => !installKeys.includes(key) && !telemetryKeys.includes(key));
  return { files: envFiles.map(({ filename }) => filename), keys, installKeys, telemetryKeys };
}

/** A target repo env file that names keys. Holds values, so it never leaves this module. */
interface CwdEnvFile {
  filename: string;
  parsed: Record<string, string>;
}

function readCwdEnvFiles(cwd: string): CwdEnvFile[] {
  const envFiles: CwdEnvFile[] = [];
  for (const filename of BUN_AUTO_LOADED_ENV_FILES) {
    const filepath = resolve(cwd, filename);
    // dotenv.config with processEnv:{} parses without writing to process.env.
    // quiet:true suppresses dotenv's own `injected env` line —
    // which always reports (0) here because processEnv:{} is a throwaway object
    // and would mislead operators into thinking the file was empty (see #1302).
    const result = config({ path: filepath, processEnv: {}, quiet: true });
    if (result.error) {
      // ENOENT is expected (file simply doesn't exist) — all others are unexpected
      const code = (result.error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        process.stderr.write(
          `[archon] Warning: could not parse ${filepath} for CWD env stripping: ${result.error.message}\n`
        );
      }
      continue;
    }
    const parsed = result.parsed ?? {};
    const parsedKeys = Object.keys(parsed);
    if (parsedKeys.length === 0 || isInstallEnvFile(cwd, filename, parsedKeys)) continue;
    envFiles.push({ filename, parsed });
  }
  return envFiles;
}

/**
 * Whether `cwd`'s `filename` is the install env file, `ARCHON_HOME/.env`. Never when it names
 * a key that decides the home: Bun may have loaded that key from this very file, so the home
 * it points at could be the file's own choice, and the file stays a target repo's for the
 * boot refusal to report.
 */
function isInstallEnvFile(cwd: string, filename: string, parsedKeys: string[]): boolean {
  if (filename !== '.env' || namesHomeInput(parsedKeys)) return false;
  // Compared by realpath: the home (macOS /tmp, a linked ~/.archon) may name the cwd through a link.
  const home = getArchonHome();
  return existsSync(home) && realpathSync(home) === realpathSync(cwd);
}
