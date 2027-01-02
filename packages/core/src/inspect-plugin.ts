import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import {
  describePluginCheckFailure,
  stdinKeptOpen,
  stopOwnedGroup,
  validateCommand,
  type PluginCheckFailure,
} from '@archon/paths/plugin-process';
import {
  PluginProtocolError,
  PluginProtocolMismatchError,
  type PluginIO,
} from '@archon/provider-contract/plugin';

/** Names the command without its arguments, which can hold a secret. */
export class PluginCheckError extends Error {
  constructor(
    command: string,
    public readonly failure: PluginCheckFailure
  ) {
    super(`Plugin ${command} ${describePluginCheckFailure(failure)}`);
    this.name = 'PluginCheckError';
  }
}

/**
 * Start a plugin executable Archon has not run before, run `handshake` against it and stop it.
 *
 * The plugin is kept running until the stop, so its process group is still ours to signal.
 * After a failed stop this reports the process instead of waiting for one that may never close.
 *
 * A plugin it started is refused with a `PluginCheckError`, or with the handshake's own
 * `PluginProtocolMismatchError`.
 */
export async function inspectPlugin<T>(
  plugin: {
    argv: readonly [string, ...string[]];
    /** The inherited environment when absent. */
    env?: NodeJS.ProcessEnv;
  },
  handshake: (io: PluginIO) => Promise<T>
): Promise<T> {
  const [executable, ...args] = plugin.argv;
  const invalid = validateCommand(executable);
  if (invalid) throw new Error(`Plugin ${executable}: ${invalid}`);
  const spawnedAt = Date.now();
  let child;
  try {
    child = spawn(executable, args, {
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: plugin.env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch {
    throw new PluginCheckError(executable, { kind: 'did_not_start' });
  }
  const { pid, stdin, stdout } = child;
  const closed = new Promise<void>(resolve => {
    child.once('close', () => resolve());
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const failed = new Promise<never>((_, reject) => {
    child.on('error', () => {
      reject(new PluginCheckError(executable, { kind: 'did_not_start' }));
    });
    stdin.on('error', () => {
      reject(new PluginCheckError(executable, { kind: 'ended_early' }));
    });
    timer = setTimeout(() => {
      reject(new PluginCheckError(executable, { kind: 'timed_out' }));
    }, 10_000);
  });
  const stop = async (): Promise<void> => {
    try {
      // Without a pid nothing started, so there is nothing to stop.
      if (pid !== undefined)
        await stopOwnedGroup(child, spawnedAt).catch(() => {
          throw new PluginCheckError(executable, { kind: 'not_stopped', pid });
        });
    } finally {
      stdin.destroy();
      stdout.destroy();
    }
    await closed;
  };
  try {
    return await Promise.race([
      handshake({ readable: Readable.toWeb(stdout), writable: stdinKeptOpen(stdin) }),
      failed,
    ]);
  } catch (error) {
    if (error instanceof PluginCheckError || error instanceof PluginProtocolMismatchError)
      throw error;
    // Remote errors and transport diagnostics can contain credentials or user messages, so only
    // the kind of failure is passed on. A handshake throws a `PluginProtocolError` or a
    // `PluginRemoteError`: what is not a closed connection is an answer Archon cannot use.
    const disconnected = error instanceof PluginProtocolError && error.reason === 'closed';
    throw new PluginCheckError(executable, {
      kind: disconnected ? 'ended_early' : 'invalid_answer',
    });
  } finally {
    clearTimeout(timer);
    await stop();
  }
}
