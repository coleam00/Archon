import { spyOn } from 'bun:test';
import { format } from 'node:util';
import { closeDatabase } from '@archon/core/db/connection';
import { getLogLevel, setLogLevel, setLogSink } from '@archon/paths';
import { applyEnvLogLevel, resetLogLevelOverride } from '@archon/paths/logger';
import type { CliEnv } from '../run-cli';

/**
 * Runs a command in this process the way `cli.ts` would and captures what it printed:
 * `console.log` and `process.stdout.write` into `stdout`; `console.error`,
 * `process.stderr.write` and the log sink into `stderr`. A returned number is the exit
 * status, as a route function's is; a throw is status 1, as `cli.ts` reports it.
 */
export async function captureCommand(
  env: NodeJS.ProcessEnv,
  command: () => Promise<void | number>
): Promise<{ status: number; stdout: string; stderr: string; output: string }> {
  const saved = { ...process.env };
  const level = getLogLevel();
  let stdout = '';
  let stderr = '';
  const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdout += `${format(...args)}\n`;
  });
  const error = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    stderr += `${format(...args)}\n`;
  });
  const write = captureWrites(process.stdout, chunk => {
    stdout += chunk;
  });
  const writeError = captureWrites(process.stderr, chunk => {
    stderr += chunk;
  });
  setLogSink(line => {
    stderr += line;
  });
  Object.assign(process.env, { DATABASE_URL: '', ARCHON_TELEMETRY_DISABLED: '1' }, env);
  setLogLevel('debug');
  let status = 0;
  try {
    status = (await command()) ?? 0;
  } catch (error) {
    status = 1;
    stderr += `${error instanceof Error ? error.message : String(error)}\n`;
  } finally {
    try {
      await closeDatabase();
    } finally {
      log.mockRestore();
      error.mockRestore();
      write.mockRestore();
      writeError.mockRestore();
      setLogSink(undefined);
      setLogLevel(level);
      for (const key of Object.keys(process.env)) {
        if (!(key in saved)) delete process.env[key];
      }
      Object.assign(process.env, saved);
    }
  }
  return { status, stdout, stderr, output: stdout + stderr };
}

/** Keeps each chunk written to `stream`, then calls the write callback a writer may await. */
function captureWrites(stream: NodeJS.WriteStream, keep: (chunk: string) => void) {
  return spyOn(stream, 'write').mockImplementation(((
    chunk: string | Uint8Array,
    encodingOrCallback?: unknown,
    callback?: () => void
  ) => {
    keep(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    (typeof encodingOrCallback === 'function' ? (encodingOrCallback as () => void) : callback)?.();
    return true;
  }) as typeof stream.write);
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
 * cleared afterwards.
 */
export async function captureCli(
  argv: string[],
  env: NodeJS.ProcessEnv = {},
  cliEnv: Partial<CliEnv> = {}
): ReturnType<typeof captureCommand> {
  const { runCli } = await import('../run-cli');
  const routeLoader = await import('../routes/route-loader');
  const { registerHostProviders } = await import('@archon/core/providers/register-host-providers');
  const { clearRegistry } = await import('@archon/providers');
  let warnings = '';
  let registered = false;
  const warn = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings += `${format(...args)}\n`;
  });
  const register = spyOn(routeLoader, 'registerProviders').mockImplementation(async () => {
    if (registered) return;
    registered = true;
    await registerHostProviders();
  });
  clearRegistry();
  try {
    const result = await captureCommand(env, async () => {
      resetLogLevelOverride();
      applyEnvLogLevel();
      const snapshot = { ...process.env };
      return await runCli(argv, {
        inheritedEnv: cliEnv.inheritedEnv ?? snapshot,
        forgeTrustedEnv: cliEnv.forgeTrustedEnv ?? snapshot,
      });
    });
    const stderr = warnings + result.stderr;
    return { ...result, stderr, output: result.stdout + stderr };
  } finally {
    warn.mockRestore();
    register.mockRestore();
    clearRegistry();
  }
}

export async function captureWorkflowCommand(
  archonHome: string,
  command: (
    host: import('@archon/core/workflows/host-store').WorkflowHost
  ) => Promise<void | number>
): ReturnType<typeof captureCommand> {
  return captureCommand({ ARCHON_HOME: archonHome }, async () => {
    const { setPlatformPolicies } = await import('@archon/core/platforms/registry');
    const { defaultPlatformPolicies } = await import('@archon/adapters/platform-policies');
    const { registerHostProviders } = await import(
      '@archon/core/providers/register-host-providers'
    );
    const { clearRegistry } = await import('@archon/providers');
    const { registerGitHubAppAuthProvider } = await import('@archon/core/workflows/store-adapter');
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
