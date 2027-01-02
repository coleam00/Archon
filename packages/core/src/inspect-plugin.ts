import { Readable, Writable } from 'node:stream';
import { spawnOwnedTree } from '@archon/paths/owned-tree';
import {
  describePluginCheckFailure,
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
 * Start a plugin executable Archon has not run before, run `handshake` against it and stop it
 * with every process it started.
 *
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
  let tree;
  try {
    tree = spawnOwnedTree(executable, args, {
      env: plugin.env,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsJob: true,
    });
  } catch {
    throw new PluginCheckError(executable, { kind: 'did_not_start' });
  }
  const { child, stop: stopTree, release } = tree;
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
  let stopping: Promise<boolean> | undefined;
  const stop = (): Promise<boolean> => (stopping ??= stopTree());
  // A child the plugin left may hold its stdout, and the handshake reads until that closes. A
  // failed stop is reported below.
  child.once('exit', () => void stop().catch(() => undefined));
  const end = async (): Promise<void> => {
    try {
      // Without a pid nothing started, so there is nothing to stop.
      if (pid !== undefined)
        await stop().catch(() => {
          throw new PluginCheckError(executable, { kind: 'not_stopped', pid });
        });
    } finally {
      stdin.destroy();
      stdout.destroy();
      release();
    }
    await closed;
  };
  try {
    // Nothing started, and the child's `error` event says so.
    if (pid === undefined) return await failed;
    return await Promise.race([
      handshake({ readable: Readable.toWeb(stdout), writable: Writable.toWeb(stdin) }),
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
    await end();
  }
}
