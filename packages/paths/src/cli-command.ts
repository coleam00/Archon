import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { BUNDLED_IS_BINARY } from './bundled-build';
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
 * entry restores the command inherited from its launching CLI. The value is a
 * JSON string array. A container execution does not inherit it: the host's
 * executable path is not assumed to exist there.
 */
export function publishArchonCliCommand(env: NodeJS.ProcessEnv = process.env): void {
  env.ARCHON_CLI_COMMAND = JSON.stringify(archonCliInvocation());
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
 * Install an `archon` shim that execs `command`, and return its directory. A run puts the
 * directory first on a node's PATH so `archon` typed in an agent or bash shell reaches the
 * engine running the run, not whatever `archon` comes later on PATH. The directory holds
 * only `archon`, so putting it first shadows nothing else. Throws when it cannot be written.
 *
 * The directory is keyed by the argv's digest: two engines sharing one ARCHON_HOME (a
 * release binary and a source checkout) must never rewrite each other's shim. One fixed
 * path would make the last writer win for both, sending one engine's runs to the other.
 *
 * The argv is baked into the script rather than parsed from ARCHON_CLI_COMMAND at call
 * time: sh has no JSON parser, and a binary install may have neither bun nor jq.
 */
export function installArchonCliShim(command: readonly string[]): string {
  const digest = createHash('sha256').update(JSON.stringify(command)).digest('hex').slice(0, 16);
  const shimDir = join(getArchonHome(), 'bin', 'archon-shim', digest);
  installManagedScript(join(shimDir, 'archon'), archonCliShimScript(command));
  return shimDir;
}

function archonCliShimScript(command: readonly string[]): string {
  // Git Bash (MSYS), which runs bash nodes and Claude Code's shell on Windows, executes
  // `C:/...` paths, and Windows accepts forward slashes, so drive paths are written that way.
  const argv = command
    .map(part => (process.platform === 'win32' ? part.replaceAll('\\', '/') : part))
    .map(part => `'${part.replaceAll("'", "'\\''")}'`)
    .join(' ');
  return [
    '#!/bin/sh',
    '# `archon` shim for Archon workflow runs: runs the engine that started the run',
    '# (its ARCHON_CLI_COMMAND), not whatever `archon` comes later on PATH.',
    `exec ${argv} "$@"`,
    '',
  ].join('\n');
}
