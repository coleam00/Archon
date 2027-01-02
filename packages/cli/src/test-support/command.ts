import { spyOn } from 'bun:test';
import { closeDatabase } from '@archon/core/db/connection';
import { getLogLevel, setLogLevel } from '@archon/paths';
import { type CapturedOutput, captureOutput, type OutputChannel } from '@archon/paths/test-utils';
import { applyEnvLogLevel, resetLogLevelOverride } from '@archon/paths/logger';
import type { CliEnv } from '../run-cli';
import type { CliOperations } from '../routes/operator-operations';
import { CommandRefused, printRefusal } from '../utils/print-refusal';

/**
 * Runs a command in this process the way `cli.ts` would and captures what it printed:
 * `console.log` and `process.stdout.write` into `stdout`; `console.error`,
 * `process.stderr.write` and the log sink into `stderr`. A returned number is the exit
 * status, as a route function's is; a throw is status 1, as `cli.ts` reports it, but for a
 * refusal, which prints and exits as without `--json`. For the document, end the command with
 * `answered`.
 */
export async function captureCommand(
  env: NodeJS.ProcessEnv,
  command: () => Promise<void | number>
): Promise<{ status: number; stdout: string; stderr: string; output: string }> {
  const { status, captured } = await runCaptured(env, command);
  const stdout = captured.text(STDOUT_CHANNELS);
  const stderr = captured.text(STDERR_CHANNELS);
  return { status, stdout, stderr, output: stdout + stderr };
}

const STDOUT_CHANNELS: OutputChannel[] = ['console.log', 'stdout'];
const STDERR_CHANNELS: OutputChannel[] = ['console.error', 'stderr', 'log', 'returned'];

/** Runs `command` as `captureCommand` describes, returning every capture by channel. */
async function runCaptured(
  env: NodeJS.ProcessEnv,
  command: () => Promise<void | number>
): Promise<{ status: number; captured: CapturedOutput }> {
  const saved = { ...process.env };
  const level = getLogLevel();
  const captured = captureOutput();
  Object.assign(process.env, { DATABASE_URL: '', ARCHON_TELEMETRY_DISABLED: '1' }, env);
  setLogLevel('debug');
  let status = 0;
  try {
    status = (await command()) ?? 0;
  } catch (error) {
    status = 1;
    if (error instanceof CommandRefused)
      status = await printRefusal(error.refusal, false, error.print);
    else captured.record(`${error instanceof Error ? error.message : String(error)}\n`);
  } finally {
    try {
      await closeDatabase();
    } finally {
      captured.restore();
      setLogLevel(level);
      for (const key of Object.keys(process.env)) {
        if (!(key in saved)) delete process.env[key];
      }
      Object.assign(process.env, saved);
    }
  }
  return { status, captured };
}

/**
 * Runs one CLI invocation in process, through the `runCli` the process entry calls,
 * and captures what it wrote. The process boot does not run: no env file loads, and
 * `inheritedEnv` and `forgeTrustedEnv` default to process.env with `env` applied. Pass
 * `--cwd`: the test runner's working directory is not the project's.
 *
 * The log level starts where the boot leaves it, from LOG_LEVEL (an invalid value falls
 * back to info, as in the CLI), not at captureCommand's debug. Route-loader registers
 * providers once per process, which is once per invocation for the real CLI; here it is
 * made once per invocation, against the invocation's own home, and the registry is
 * cleared afterwards. `operations` is the table the CLI serves; a test of an entry the
 * operator table does not hold hands it its own.
 */
export async function captureCli(
  argv: string[],
  env: NodeJS.ProcessEnv = {},
  cliEnv: Partial<CliEnv> = {},
  operations?: CliOperations
): ReturnType<typeof captureCommand> {
  const { runCli } = await import('../run-cli');
  const routeLoader = await import('../routes/route-loader');
  const { registerHostProviders } = await import('@archon/core/providers/register-host-providers');
  const { clearRegistry } = await import('@archon/providers');
  const { clearRemoteAliasSource } = await import('@archon/core/services/remote-aliases');
  const { clearBranchPullRequestSource } = await import(
    '@archon/core/services/branch-pull-requests'
  );
  let registered = false;
  const register = spyOn(routeLoader, 'registerProviders').mockImplementation(async () => {
    if (registered) return;
    registered = true;
    await registerHostProviders();
  });
  clearRegistry();
  try {
    const { status, captured } = await runCaptured(env, async () => {
      resetLogLevelOverride();
      applyEnvLogLevel();
      const snapshot = { ...process.env };
      return await runCli(
        argv,
        {
          inheritedEnv: cliEnv.inheritedEnv ?? snapshot,
          forgeTrustedEnv: cliEnv.forgeTrustedEnv ?? snapshot,
        },
        operations
      );
    });
    // A warning printed before the command's own output reads first, as the CLI shows it.
    const stdout = captured.text(STDOUT_CHANNELS);
    const stderr = captured.text(['console.warn']) + captured.text(STDERR_CHANNELS);
    return { status, stdout, stderr, output: stdout + stderr };
  } finally {
    register.mockRestore();
    clearRegistry();
    clearRemoteAliasSource();
    clearBranchPullRequestSource();
  }
}

export async function captureWorkflowCommand(
  archonHome: string,
  command: (
    host: import('@archon/core/workflows/host-store').WorkflowHost
  ) => Promise<void | number>,
  /** Set before the host is created, so host startup reads it (GitHub App config, node env). */
  env: NodeJS.ProcessEnv = {}
): ReturnType<typeof captureCommand> {
  return captureCommand({ ...env, ARCHON_HOME: archonHome }, async () => {
    const { setPlatformPolicies } = await import('@archon/core/platforms/registry');
    const { defaultPlatformPolicies } = await import('@archon/adapters/platform-policies');
    const { registerHostProviders } = await import(
      '@archon/core/providers/register-host-providers'
    );
    const { clearRegistry } = await import('@archon/providers');
    const { registerGitHubAppAuthProvider } = await import('@archon/core/github-auth/process-app');
    const { createCliWorkflowHost } = await import('../utils/workflow-host');
    setPlatformPolicies(defaultPlatformPolicies);
    clearRegistry();
    registerGitHubAppAuthProvider(null);
    try {
      await registerHostProviders();
      return await command(await createCliWorkflowHost({ forgeTrustedEnv: process.env }));
    } finally {
      clearRegistry();
      registerGitHubAppAuthProvider(null);
    }
  });
}

/** What a command run in process reported: its exit code and everything it printed. */
export interface CommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Run `command` with `process.stdout` and `process.stderr` writes captured. JSON lines go
 * through `writeJsonLine`, which writes to the stream rather than through `console.log`, so
 * `captureCommand` alone misses them.
 */
export async function captureStreams<T>(
  command: () => Promise<T>
): Promise<{ value: T; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const capture =
    (into: (text: string) => void) =>
    (chunk: unknown, ...rest: unknown[]): boolean => {
      into(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk as Uint8Array));
      const done = rest.find(arg => typeof arg === 'function') as (() => void) | undefined;
      done?.();
      return true;
    };
  const out = spyOn(process.stdout, 'write').mockImplementation(
    capture(text => (stdout += text)) as typeof process.stdout.write
  );
  const err = spyOn(process.stderr, 'write').mockImplementation(
    capture(text => (stderr += text)) as typeof process.stderr.write
  );
  try {
    const value = await command();
    return { value, stdout, stderr };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

/**
 * `captureWorkflowCommand` for a command that returns its exit code and prints JSON lines:
 * its exit code, and stdout and stderr whether printed through `console` or the streams.
 */
export async function captureWorkflowCommandOutput(
  archonHome: string,
  command: (
    host: import('@archon/core/workflows/host-store').WorkflowHost
  ) => Promise<number | void>
): Promise<CommandOutput> {
  let code = 0;
  const { value, stdout, stderr } = await captureStreams(() =>
    captureWorkflowCommand(archonHome, async host => {
      code = (await command(host)) ?? 0;
    })
  );
  return {
    exitCode: value.status || code,
    stdout: stdout + value.stdout,
    stderr: stderr + value.stderr,
  };
}
