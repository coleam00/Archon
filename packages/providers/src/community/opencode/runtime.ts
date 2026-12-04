import { createLogger } from '@archon/paths';
import { archonCliShimPath } from '@archon/paths/cli-command';
import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const OPENCODE_START_TIMEOUT_MS = 5000;
const OPENCODE_START_MAX_RETRIES = 3;

function generateRandomPassword(): string {
  return randomBytes(32).toString('hex');
}

// Deliberately no `permission` key here: the embedded server must inherit
// whatever `ask`/`allow`/`deny` policy the user's own OpenCode config (global
// or project) resolves to. An embedded server is not an execution sandbox,
// and a node's `tools`/`disallowedTools` map (agent-config.ts) is an
// orthogonal enable/disable gate, not a substitute for the user's directory
// or repeated-action approval policy. A workflow node running unattended
// against an unresolved `ask` permission must fail fast instead of hanging
// (see session.ts's/multi-agent.ts's `permission.asked` handling, issue
// #3332) — it must not have its permissions silently broadened to avoid
// that hang.
//
// This is safe because `config` here becomes `OPENCODE_CONFIG_CONTENT`
// (see `createOpencodeServer` in @opencode-ai/sdk), which OpenCode *merges*
// into the resolved config rather than replacing it wholesale
// (https://opencode.ai/docs/config/#config-file — "Configuration files are
// merged together, not replaced"). Verified live: an embedded server built
// with this exact config, given no local project config, still honored this
// machine's real `~/.config/opencode/opencode.jsonc` `external_directory`
// allow-list for a path outside the session's working directory. Omitting
// `permission` here means this layer contributes nothing to that key, so
// the user's real global/project config still resolves it. Two categories,
// `doom_loop` and `external_directory`, default to `ask` upstream when
// nothing configures them at all (https://opencode.ai/docs/permissions/#defaults);
// an unattended node can legitimately hit the `permission.asked` fail-fast
// path for those two unless the user's own OpenCode config sets them to `allow`.
function buildEmbeddedServerConfig(startupPort: number): Record<string, unknown> {
  return {
    server: {
      hostname: '127.0.0.1',
      port: startupPort,
      password: generateRandomPassword(),
    },
  };
}

async function startEmbeddedOpencode(
  createOpencode: (
    options: Record<string, unknown>
  ) => Promise<{ client: unknown; server: { url: string; close(): void } }>,
  startupPort: number
): Promise<{ client: unknown; server: { url: string; close(): void } }> {
  // Clear any pre-existing OpenCode server credential env vars so the embedded
  // server uses the random password generated in buildEmbeddedServerConfig rather
  // than picking up credentials intended for an external server instance.
  // Only clear them when they are actually set to avoid unnecessary mutations.
  if (process.env.OPENCODE_SERVER_PASSWORD !== undefined) {
    delete process.env.OPENCODE_SERVER_PASSWORD;
  }
  if (process.env.OPENCODE_SERVER_USERNAME !== undefined) {
    delete process.env.OPENCODE_SERVER_USERNAME;
  }

  // The server runs every OpenCode agent's shell, and it takes no per-node environment,
  // so `archon` there reaches this engine only if the server itself starts with the
  // engine's archon shim first on PATH. The shim is per process, not per node, so it is
  // safe to share. The SDK spawns from `process.env` (it takes no env option) synchronously
  // inside `createOpencode`, so the search path is laid over `process.env` for that call
  // only and restored before anything else runs. runtime-launch-env.test.ts pins that ordering.
  const shimPath = archonCliShimPath(process.env);
  const saved = shimPath === undefined ? undefined : process.env[shimPath[0]];
  if (shimPath) process.env[shimPath[0]] = shimPath[1];
  let started: ReturnType<typeof createOpencode>;
  try {
    // The SDK binds startup signals for the process lifetime; caller cancellation
    // belongs to acquisition and sessions, while the final release owns shutdown.
    started = createOpencode({
      hostname: '127.0.0.1',
      port: startupPort,
      timeout: OPENCODE_START_TIMEOUT_MS,
      config: buildEmbeddedServerConfig(startupPort),
    });
  } finally {
    if (shimPath) {
      if (saved === undefined) delete process.env[shimPath[0]];
      else process.env[shimPath[0]] = saved;
    }
  }
  return await started;
}

export interface OpencodeClientLike {
  session: {
    create(options?: Record<string, unknown>): Promise<{ data?: { id?: string } }>;
    get(options: Record<string, unknown>): Promise<{ data?: { id?: string } }>;
    promptAsync(options: Record<string, unknown>): Promise<unknown>;
    abort(options: Record<string, unknown>): Promise<unknown>;
    message(
      options: Record<string, unknown>
    ): Promise<{ data?: { info?: Record<string, unknown> } }>;
  };
  event: {
    subscribe(options?: Record<string, unknown>): Promise<{
      stream: AsyncIterable<unknown>;
    }>;
  };
  instance?: {
    dispose(options?: Record<string, unknown>): Promise<unknown>;
  };
}

export interface EmbeddedRuntime {
  client: OpencodeClientLike;
  server: { url: string; close(): void };
  refCount: number;
  /** Promise that created this runtime - used to prevent race conditions on release */
  creationPromise: Promise<EmbeddedRuntime>;
}

let embeddedRuntimePromise: Promise<EmbeddedRuntime> | undefined;
let cachedLog: ReturnType<typeof createLogger> | undefined;

function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.opencode');
  return cachedLog;
}

function extractPortFromUrl(url: string): number | undefined {
  try {
    const parsed = new URL(url);
    const port = parsed.port ? parseInt(parsed.port, 10) : undefined;
    return port && !isNaN(port) ? port : undefined;
  } catch {
    return undefined;
  }
}

function findProcessByPort(port: number): number | undefined {
  try {
    if (process.platform === 'win32') {
      const result = execSync(
        `powershell.exe -Command "(Get-NetTCPConnection -LocalPort ${port} -ErrorAction SilentlyContinue).OwningProcess"`,
        { encoding: 'utf8', timeout: 5000, windowsHide: true }
      ).trim();
      const pid = parseInt(result, 10);
      return pid && !isNaN(pid) ? pid : undefined;
    } else {
      const result = execSync(`lsof -ti:${port} 2>/dev/null || fuser ${port}/tcp 2>/dev/null`, {
        encoding: 'utf8',
        timeout: 5000,
        shell: '/bin/sh',
        windowsHide: true,
      }).trim();
      const pid = parseInt(result, 10);
      return pid && !isNaN(pid) ? pid : undefined;
    }
  } catch {
    return undefined;
  }
}

function killProcess(pid: number): void {
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /F /PID ${pid}`, { timeout: 5000, windowsHide: true });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch (error) {
    getLog().warn({ err: error, pid }, 'opencode.process_kill_failed');
  }
}

function isPortBindConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code.toUpperCase() === 'EADDRINUSE'
  );
}

function pickRandomStartupPort(): number {
  // Keep away from privileged and commonly reserved ports.
  return Math.floor(Math.random() * 40000) + 20000;
}

export async function acquireEmbeddedRuntime(signal?: AbortSignal): Promise<EmbeddedRuntime> {
  if (signal?.aborted) {
    throw new Error('OpenCode runtime startup aborted');
  }

  if (!embeddedRuntimePromise) {
    let resolveRuntime: ((runtime: EmbeddedRuntime) => void) | undefined;
    let rejectRuntime: ((error: unknown) => void) | undefined;

    const promise = new Promise<EmbeddedRuntime>((resolve, reject) => {
      resolveRuntime = resolve;
      rejectRuntime = reject;
    });
    embeddedRuntimePromise = promise;

    (async (): Promise<void> => {
      try {
        const { createOpencode } = await import('@opencode-ai/sdk');

        let runtime: { client: unknown; server: { url: string; close(): void } } | undefined;
        let lastError: unknown;

        for (let attempt = 0; attempt < OPENCODE_START_MAX_RETRIES; attempt += 1) {
          const startupPort = pickRandomStartupPort();

          try {
            runtime = await startEmbeddedOpencode(createOpencode, startupPort);
            break;
          } catch (error) {
            lastError = error;
            if (!isPortBindConflict(error) || attempt >= OPENCODE_START_MAX_RETRIES - 1) {
              throw error;
            }

            getLog().warn(
              {
                err: error,
                startupPort,
                attempt: attempt + 1,
                maxAttempts: OPENCODE_START_MAX_RETRIES,
              },
              'opencode.runtime_start_retry_after_port_conflict'
            );
          }
        }

        if (!runtime) {
          throw lastError instanceof Error
            ? lastError
            : new Error('OpenCode runtime failed to start after retries');
        }

        resolveRuntime?.({
          client: runtime.client as OpencodeClientLike,
          server: runtime.server,
          refCount: 0,
          creationPromise: promise,
        });
      } catch (error) {
        embeddedRuntimePromise = undefined;
        rejectRuntime?.(error);
      }
    })();
  }

  const acquisition = embeddedRuntimePromise.then(runtime => {
    runtime.refCount += 1;
    return runtime;
  });
  if (!signal) return await acquisition;

  return await new Promise<EmbeddedRuntime>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('OpenCode runtime startup aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();

    acquisition.then(
      runtime => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          releaseEmbeddedRuntime(runtime);
          onAbort();
        } else {
          resolve(runtime);
        }
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

export function releaseEmbeddedRuntime(runtime: EmbeddedRuntime): void {
  runtime.refCount = Math.max(0, runtime.refCount - 1);
  if (runtime.refCount > 0) return;

  try {
    runtime.server.close();
  } finally {
    // Force-kill the underlying OpenCode child process.  server.close()
    // only tears down the HTTP listener; the embedded Node / opencode
    // processes remain alive on Windows and leak.
    const port = extractPortFromUrl(runtime.server.url);
    if (port) {
      const pid = findProcessByPort(port);
      if (pid) {
        getLog().debug({ port, pid }, 'opencode.killing_embedded_process');
        killProcess(pid);
      }
    }

    if (embeddedRuntimePromise === runtime.creationPromise) {
      embeddedRuntimePromise = undefined;
    }
  }
}

/**
 * Dispose OpenCode's cached instance for a directory so newly materialized
 * inline agents are discovered on the next request.
 */
export async function disposeInstanceForDirectory(
  client: OpencodeClientLike,
  directory: string
): Promise<void> {
  if (!client.instance?.dispose) return;

  try {
    await client.instance.dispose({ query: { directory } });
  } catch (error) {
    getLog().warn(
      {
        err: error,
        directory,
      },
      'opencode.instance_dispose_failed'
    );
  }
}

/** Check SDK and executable availability without starting a server or binding a port. */
export async function probeOpencodeRuntime(
  signal: AbortSignal
): Promise<'ready' | 'sdk-entrypoint-missing' | 'executable-missing'> {
  signal.throwIfAborted();
  const mod = await import('@opencode-ai/sdk');
  signal.throwIfAborted();
  if (typeof mod.createOpencode !== 'function') return 'sdk-entrypoint-missing';

  // Bun searches PATH (on Windows for .exe/.cmd/.bat/.com, not PATHEXT or cwd),
  // so a custom-PATHEXT or cwd-only install reads as missing. Without the option
  // it uses the PATH from process start, not the env the SDK spawn inherits.
  return Bun.which('opencode', { PATH: process.env.PATH }) === null
    ? 'executable-missing'
    : 'ready';
}

/** Reset the embedded runtime state. For testing only. */
export function resetEmbeddedRuntime(): void {
  embeddedRuntimePromise = undefined;
}
