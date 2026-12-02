import { spyOn } from 'bun:test';
import { format } from 'node:util';
import { closeDatabase } from '@archon/core/db/connection';
import { getLogLevel, setLogLevel, setLogSink } from '@archon/paths';
import { applyEnvLogLevel, resetLogLevelOverride } from '@archon/paths/logger';
import type { CliEnv } from '../run-cli';

type Captured = { status: number; stdout: string; stderr: string; output: string };

export async function captureCommand(
  env: NodeJS.ProcessEnv,
  command: () => Promise<void>
): Promise<Captured> {
  return capture(env, command, { streams: false, level: 'debug' });
}

/**
 * Runs `command` with `env` applied, capturing console output and log lines; a number
 * it returns is its exit status, a throw is status 1. With `streams`, writes straight
 * to process.stdout and process.stderr are captured too, in order with console output.
 * `level` is the log level the command starts at; `process` is the one the CLI boot
 * applies from LOG_LEVEL, including its fallback for an invalid value.
 */
async function capture(
  env: NodeJS.ProcessEnv,
  command: () => Promise<number | void>,
  { streams, level: start }: { streams: boolean; level: 'debug' | 'process' }
): Promise<Captured> {
  const saved = { ...process.env };
  const level = getLogLevel();
  let stdout = '';
  let stderr = '';
  const spies: ReturnType<typeof spyOn>[] = [];
  let status = 0;
  try {
    spies.push(
      spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        stdout += `${format(...args)}\n`;
      }),
      spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        stderr += `${format(...args)}\n`;
      })
    );
    if (streams) {
      spies.push(
        spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
          stderr += `${format(...args)}\n`;
        }),
        // utils/stdout.ts waits on the write callback, so the spy must call it.
        spyOn(process.stdout, 'write').mockImplementation(
          streamWrite(text => {
            stdout += text;
          })
        ),
        spyOn(process.stderr, 'write').mockImplementation(
          streamWrite(text => {
            stderr += text;
          })
        )
      );
    }
    setLogSink(line => {
      stderr += line;
    });
    Object.assign(process.env, { DATABASE_URL: '', ARCHON_TELEMETRY_DISABLED: '1' }, env);
    if (start === 'debug') setLogLevel('debug');
    else {
      resetLogLevelOverride();
      applyEnvLogLevel();
    }
    status = (await command()) ?? 0;
  } catch (error) {
    status = 1;
    stderr += `${error instanceof Error ? error.message : String(error)}\n`;
  } finally {
    try {
      await closeDatabase();
    } finally {
      for (const spy of spies) spy.mockRestore();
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

function streamWrite(append: (text: string) => void) {
  return (...args: unknown[]): boolean => {
    const [chunk] = args;
    append(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk as Uint8Array));
    const callback = args.find(arg => typeof arg === 'function');
    if (typeof callback === 'function') (callback as () => void)();
    return true;
  };
}

/**
 * Runs one CLI invocation in process, through the `runCli` the process entry calls,
 * and captures what it wrote. The process boot does not run: no env file loads, and
 * `inheritedEnv` and `forgeTrustedEnv` default to process.env with `env` applied. Pass
 * `--cwd`: the test runner's working directory is not the project's.
 *
 * Route-loader registers providers once per process, which is once per invocation for
 * the real CLI. Here it is made once per invocation, against the invocation's own home,
 * and the registry is cleared afterwards.
 */
export async function captureCli(
  argv: string[],
  env: NodeJS.ProcessEnv = {},
  cliEnv: Partial<CliEnv> = {}
): Promise<Captured> {
  const { runCli } = await import('../run-cli');
  const routeLoader = await import('../routes/route-loader');
  const { registerHostProviders } = await import('@archon/core/providers/register-host-providers');
  const { clearRegistry } = await import('@archon/providers');
  let registered = false;
  const register = spyOn(routeLoader, 'registerProviders').mockImplementation(async () => {
    if (registered) return;
    registered = true;
    await registerHostProviders();
  });
  clearRegistry();
  try {
    return await capture(
      env,
      async () => {
        const snapshot = { ...process.env };
        return await runCli(argv, {
          inheritedEnv: cliEnv.inheritedEnv ?? snapshot,
          forgeTrustedEnv: cliEnv.forgeTrustedEnv ?? snapshot,
        });
      },
      { streams: true, level: 'process' }
    );
  } finally {
    register.mockRestore();
    clearRegistry();
  }
}

export async function captureWorkflowCommand(
  archonHome: string,
  command: (host: import('@archon/core/workflows/host-store').WorkflowHost) => Promise<void>
): Promise<Captured> {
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
      await command(await createCliWorkflowHost({ forgeTrustedEnv: process.env }));
    } finally {
      clearRegistry();
      registerGitHubAppAuthProvider(null);
    }
  });
}
