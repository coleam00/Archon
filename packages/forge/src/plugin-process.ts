import {
  redactCredentialText,
  redactCredentialValues,
  redactKnownSecrets,
} from '@archon/paths/credential-redaction';
import { spawnOwnedTree } from '@archon/paths/owned-tree';
import { validateCommand } from '@archon/paths/plugin-process';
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
  readCacheDir?: string
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (SAFE_ENV.has(key.toUpperCase()) && value !== undefined) clean[key] = value;
  }
  if (forge === 'github' && env.GITHUB_URL !== undefined) clean.GITHUB_URL = env.GITHUB_URL;
  if (token !== undefined) clean.ARCHON_FORGE_TOKEN = token;
  if (readCacheDir !== undefined) clean.ARCHON_FORGE_CACHE_DIR = readCacheDir;
  return clean;
}

/**
 * Print what a plugin that answered wrote to stderr, already masked by `runPluginProcess`. The
 * answer does not show a degraded plugin, such as one whose read cache cannot be written. It
 * reaches whoever reads this process's stderr; an installed wake job discards its own.
 */
export function relayStderr(plugin: string, stderr: string): void {
  const text = stderr.trim().slice(0, 1000);
  if (text !== '') process.stderr.write(`Forge plugin ${plugin}: ${text}\n`);
}

export async function runPluginProcess(
  argv: PluginArgv,
  operationArgs: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    stdin?: string;
    token?: string;
    /** The remote address in `stdin`; its credentials are masked in stderr. */
    remote?: string | null;
    forge?: PluginMetadata['forge'];
    /** Where the plugin may keep answers to reads; see `DispatchOptions.readCacheDir`. */
    readCacheDir?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
    signal?: AbortSignal;
  }
): Promise<PluginProcessResult> {
  const redact = (text: string): string =>
    redactCredentialValues(text, options.token ? [options.token] : []);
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
    let stopping: Promise<void> | undefined;
    let tree;
    try {
      tree = spawnOwnedTree(argv.command, [...argv.args, ...operationArgs], {
        env: pluginProcessEnv(options.env, options.token, options.forge, options.readCacheDir),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsJob: true,
      });
    } catch (error) {
      resolve({
        launched: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        outputExceeded: false,
        spawnError: redact(
          error instanceof Error ? error.message : 'forge plugin process could not be launched'
        ),
      });
      return;
    }
    const { child, stop: stopTree, release } = tree;
    let launched = child.pid !== undefined;
    child.once('spawn', () => {
      launched = true;
    });
    const closePipes = (): void => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const stop = (): Promise<void> =>
      (stopping ??= stopTree().then(
        () => undefined,
        () => {
          terminationError = 'failed to terminate plugin process tree';
          child.kill('SIGKILL');
          // What survived can hold the pipes open, and the operation is bounded.
          closePipes();
        }
      ));
    // A process that left the tree can hold them too.
    const terminate = (): void => void stop().then(closePipes);
    // What the plugin left running ends with it; its answer is still read to the end.
    child.once('exit', () => void stop());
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
        await stopping;
        release();
        resolve({
          launched,
          exitCode,
          // The reply is parsed, so only known secrets are masked: the plugin's env is the
          // `pluginProcessEnv` allowlist, so this process's other secret-named env values
          // can appear in it only by coincidence, and masking them corrupts the reply.
          stdout: redactKnownSecrets(
            Buffer.concat(stdout).toString('utf8'),
            options.token ? [options.token] : []
          ),
          stderr: redactCredentialText(Buffer.concat(stderr).toString('utf8'), {
            addresses: options.remote ? [options.remote] : [],
            values: options.token ? [options.token] : [],
          }),
          timedOut,
          outputExceeded,
          ...(spawnError ? { spawnError: redact(spawnError) } : {}),
          ...(terminationError ? { terminationError } : {}),
        });
      })();
    });
    child.stdin.end(options.stdin ?? '');
  });
}
