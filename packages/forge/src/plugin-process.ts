import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { validateCommand, terminateTree } from '@archon/paths/plugin-process';
import type { PluginMetadata } from './operations';
export const FORGE_PLUGIN_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
export const FORGE_PLUGIN_TIMEOUT_MS = 30_000;

export interface PluginArgv {
  command: string;
  args: readonly string[];
}

export interface PluginProcessResult {
  /** Whether the child process reached the operating system, so a mutation may
   * have been submitted even when this call learned nothing else about it. */
  launched: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputExceeded: boolean;
  spawnError?: string;
  terminationError?: string;
}

const SAFE_ENV = new Set([
  'PATH',
  'SYSTEMROOT',
  'WINDIR',
  'SYSTEMDRIVE',
  'COMSPEC',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
]);

export function pluginProcessEnv(
  env: NodeJS.ProcessEnv,
  token?: string,
  forge?: PluginMetadata['forge'],
  plainHttpHosts: readonly string[] = []
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (SAFE_ENV.has(key.toUpperCase()) && value !== undefined) clean[key] = value;
  }
  if (forge === 'github' && env.GITHUB_URL !== undefined) clean.GITHUB_URL = env.GITHUB_URL;
  // Computed from `forge.hosts` and never copied from this process's env: a plugin that sends
  // credentials to a host must not learn its scheme from a stray variable.
  if (plainHttpHosts.length > 0) clean.ARCHON_FORGE_PLAIN_HTTP_HOSTS = plainHttpHosts.join(',');
  if (token !== undefined) clean.ARCHON_FORGE_TOKEN = token;
  return clean;
}

export function redactToken(text: string, token?: string): string {
  if (!token) return text;
  const encoded = JSON.stringify(token).slice(1, -1);
  return text.split(token).join('[REDACTED]').split(encoded).join('[REDACTED]');
}

export async function runPluginProcess(
  argv: PluginArgv,
  operationArgs: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    stdin?: string;
    token?: string;
    forge?: PluginMetadata['forge'];
    /** Hosts this install reaches over plain http; see `plainHttpHosts` in `./plugin-config`. */
    plainHttpHosts?: readonly string[];
    timeoutMs?: number;
    maxOutputBytes?: number;
    signal?: AbortSignal;
  }
): Promise<PluginProcessResult> {
  const invalid = validateCommand(argv.command);
  if (invalid)
    return {
      launched: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      outputExceeded: false,
      spawnError: invalid,
    };
  if (options.signal?.aborted)
    return {
      launched: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: true,
      outputExceeded: false,
    };

  return new Promise(resolve => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let timedOut = false;
    let outputExceeded = false;
    let spawnError: string | undefined;
    let terminationError: string | undefined;
    let terminating: Promise<void> | undefined;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(argv.command, [...argv.args, ...operationArgs], {
        detached: process.platform !== 'win32',
        env: pluginProcessEnv(
          options.env,
          options.token,
          options.forge,
          options.plainHttpHosts ?? []
        ),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: (options.timeoutMs ?? FORGE_PLUGIN_TIMEOUT_MS) + 5_000,
        killSignal: 'SIGKILL',
      });
    } catch (error) {
      resolve({
        launched: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        outputExceeded: false,
        spawnError: redactToken(
          error instanceof Error ? error.message : 'forge plugin process could not be launched',
          options.token
        ),
      });
      return;
    }
    let launched = child.pid !== undefined;
    child.once('spawn', () => {
      launched = true;
    });
    const terminate = (): void => {
      if (terminating || child.pid === undefined) return;
      terminating = terminateTree(child.pid)
        .catch(() => {
          terminationError = 'failed to terminate plugin process tree';
          child.kill('SIGKILL');
        })
        .finally(() => {
          // A surviving descendant can keep inherited pipes open after the
          // parent exits. Teardown must still release the bounded operation.
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs ?? FORGE_PLUGIN_TIMEOUT_MS);
    const abort = (): void => {
      timedOut = true;
      terminate();
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    const capture = (target: Buffer[], chunk: Buffer): void => {
      if (outputExceeded) return;
      bytes += chunk.byteLength;
      if (bytes > (options.maxOutputBytes ?? FORGE_PLUGIN_MAX_OUTPUT_BYTES)) {
        outputExceeded = true;
        terminate();
      } else target.push(chunk);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      capture(stdout, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      capture(stderr, chunk);
    });
    child.on('error', error => {
      spawnError = error.message;
    });
    child.stdin.on('error', error => {
      if (!['EPIPE', 'ERR_STREAM_DESTROYED'].includes((error as NodeJS.ErrnoException).code ?? ''))
        spawnError = error.message;
    });
    child.on('close', exitCode => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      void (async (): Promise<void> => {
        await terminating;
        resolve({
          launched,
          exitCode,
          stdout: redactToken(Buffer.concat(stdout).toString('utf8'), options.token),
          stderr: redactToken(Buffer.concat(stderr).toString('utf8'), options.token),
          timedOut,
          outputExceeded,
          ...(spawnError ? { spawnError: redactToken(spawnError, options.token) } : {}),
          ...(terminationError ? { terminationError } : {}),
        });
      })();
    });
    child.stdin.end(options.stdin ?? '');
  });
}
