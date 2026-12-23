import { createHash } from 'node:crypto';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { BUNDLED_IS_BINARY } from './bundled-build';
import { envPath, envPathKey } from './env-path';
import { getArchonHome } from './home-paths';
import { installManagedScript } from './managed-script';

/**
 * The argv that re-enters this install's `archon` CLI, without shell parsing.
 *
 * Call this from the CLI executable or a source server. A compiled server
 * inherits ARCHON_CLI_COMMAND from its launching CLI instead: its own executable
 * cannot re-enter the CLI. Source hosts run the sibling CLI entry with
 * `--no-env-file` so Bun does not load the caller's cwd `.env`.
 */
export function archonCliInvocation(): [string, ...string[]] {
  return BUNDLED_IS_BINARY
    ? [process.execPath]
    : [
        process.execPath,
        '--no-env-file',
        resolve(import.meta.dir, '..', '..', 'cli', 'src', 'cli.ts'),
      ];
}

/**
 * Publish the host command bundled workflow scripts use to call the CLI.
 *
 * The CLI and source server publish this at startup; the standalone server
 * entry restores the command inherited from its launching CLI. An SDK host
 * publishes its own `command` here. The value is a JSON string array whose
 * executable is an absolute path: a bare name is resolved once, here, on `env`'s
 * own PATH, so every reader (script nodes, the forge check, the `archon` shim)
 * runs the same file whatever PATH a node later lays over it. Throws when a bare
 * name is not on that PATH. A container execution does not inherit the value:
 * the host's executable path is not assumed to exist there.
 */
export function publishArchonCliCommand(
  env: NodeJS.ProcessEnv = process.env,
  command: readonly string[] = archonCliInvocation()
): void {
  const [executable = '', ...args] = command;
  const resolved = isAbsolute(executable)
    ? executable
    : Bun.which(executable, { PATH: envPath(env) ?? '' });
  if (resolved === null) {
    throw new Error(`Cannot publish ARCHON_CLI_COMMAND: '${executable}' is not on PATH`);
  }
  env.ARCHON_CLI_COMMAND = JSON.stringify([resolved, ...args]);
}

/**
 * The argv in `ARCHON_CLI_COMMAND`: a non-empty JSON string array, else undefined (unset,
 * empty, or malformed).
 */
export function readArchonCliCommand(
  env: NodeJS.ProcessEnv = process.env
): readonly string[] | undefined {
  let argv: unknown;
  try {
    argv = JSON.parse(env.ARCHON_CLI_COMMAND ?? '');
  } catch {
    return undefined;
  }
  return Array.isArray(argv) &&
    argv.length > 0 &&
    argv.every((part): part is string => typeof part === 'string')
    ? argv
    : undefined;
}

/**
 * The search path that makes `archon` the engine named by this process's
 * `ARCHON_CLI_COMMAND`, as its one key and value: `env`'s PATH with an `archon` shim
 * directory first, under the key `env` spells it with (`Path` from cmd or Task Scheduler),
 * so a child given this key over `env` holds one search path. Undefined when the host
 * published no usable command (an SDK host that supplied none): there is no engine argv to
 * point a shim at.
 *
 * The shim directory holds only `archon`, so putting it first shadows nothing else. An
 * entry already first is not added again, so a nested run does not stack it.
 */
export function archonCliShimPath(
  env: Readonly<Record<string, string | undefined>>
): readonly [key: string, value: string] | undefined {
  const command = readArchonCliCommand();
  if (command === undefined) return undefined;
  const key = envPathKey(env);
  const base = env[key];
  const shimDir = installArchonCliShim(command);
  if (!base) return [key, shimDir];
  return [key, base.split(delimiter)[0] === shimDir ? base : shimDir + delimiter + base];
}

/**
 * Install an `archon` shim that execs `command` as published, and return its directory.
 * Throws when it cannot be written, or when the executable is not an absolute path: the
 * shim goes first on PATH, so a bare `archon` would have its `exec` find the shim itself.
 * {@link publishArchonCliCommand} resolves a bare name before publishing.
 *
 * The directory is keyed by the argv's digest: two engines sharing one ARCHON_HOME (a
 * release binary and a source checkout) must never rewrite each other's shim. One fixed
 * path would make the last writer win for both, sending one engine's runs to the other.
 *
 * The argv is baked into the script rather than parsed from ARCHON_CLI_COMMAND at call
 * time: sh has no JSON parser, and a binary install may have neither bun nor jq.
 */
export function installArchonCliShim(command: readonly string[]): string {
  const [executable = '', ...args] = command;
  if (!isAbsolute(executable)) {
    throw new Error(
      `ARCHON_CLI_COMMAND names '${executable}', not an absolute path; publish it with publishArchonCliCommand`
    );
  }
  const digest = createHash('sha256').update(JSON.stringify(command)).digest('hex').slice(0, 16);
  const shimDir = join(getArchonHome(), 'bin', 'archon-shim', digest);
  installManagedScript(join(shimDir, 'archon'), archonCliShimScript(executable, args));
  return shimDir;
}

function archonCliShimScript(executable: string, args: readonly string[]): string {
  // Git Bash (MSYS), which runs bash nodes and Claude Code's shell on Windows, executes a
  // `C:/...` path, and Windows accepts forward slashes, so the executable is written that
  // way. Its arguments go to the engine verbatim, as a script node passes them.
  const program = process.platform === 'win32' ? executable.replaceAll('\\', '/') : executable;
  const argv = [program, ...args].map(part => `'${part.replaceAll("'", "'\\''")}'`).join(' ');
  return [
    '#!/bin/sh',
    '# `archon` shim for Archon workflow runs: runs the engine that started the run',
    '# (its ARCHON_CLI_COMMAND), not whatever `archon` comes later on PATH.',
    `exec ${argv} "$@"`,
    '',
  ].join('\n');
}

/**
 * The hidden first argument with which a compiled Archon runs one Bun script in itself:
 * `archon --internal-run-bun-script <preload file> <script file | ->`. A compiled Archon
 * carries Bun, so a script step needs no `bun` on PATH. The flag is argv, not environment,
 * so nothing it sets reaches a process the script starts.
 */
export const EMBEDDED_BUN_SCRIPT_FLAG = '--internal-run-bun-script';
