import { Readable, Writable } from 'node:stream';
import { spawnOwnedTree } from '@archon/paths/owned-tree';
import { PluginProtocolMismatchError, type PluginIO } from '@archon/provider-contract/plugin';

/**
 * Start a plugin executable Archon has not run before, run `handshake` against it and stop it
 * with every process it started.
 *
 * After a failed stop this reports the process instead of waiting for one that may never close.
 */
export async function inspectPlugin<T>(
  plugin: {
    argv: readonly [string, ...string[]];
    /** The inherited environment when absent. */
    env?: NodeJS.ProcessEnv;
    /** Names the plugin when its process could not be stopped. */
    label: string;
    /** The whole message of every other refusal except a protocol mismatch. */
    failure: string;
  },
  handshake: (io: PluginIO) => Promise<T>
): Promise<T> {
  const [executable, ...args] = plugin.argv;
  let tree;
  try {
    tree = spawnOwnedTree(executable, args, {
      env: plugin.env,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsJob: true,
    });
  } catch {
    throw new Error(plugin.failure);
  }
  const { child, stop: stopTree, release } = tree;
  const { pid, stdin, stdout } = child;
  const closed = new Promise<void>(resolve => {
    child.once('close', () => resolve());
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const failed = new Promise<never>((_, reject) => {
    child.on('error', reject);
    stdin.on('error', reject);
    timer = setTimeout(() => {
      reject(new Error('initialize timed out'));
    }, 10_000);
  });
  let stopping: Promise<boolean> | undefined;
  const stop = (): Promise<boolean> => (stopping ??= stopTree());
  // A child the plugin left may hold its stdout, and the handshake reads until that closes. A
  // failed stop is reported below.
  child.once('exit', () => void stop().catch(() => undefined));
  const end = async (): Promise<void> => {
    try {
      await stop();
    } catch {
      throw new Error(`${plugin.label}: process cleanup failed (pid ${String(pid)})`);
    } finally {
      stdin.destroy();
      stdout.destroy();
      release();
    }
    await closed;
  };
  try {
    return await Promise.race([
      handshake({ readable: Readable.toWeb(stdout), writable: Writable.toWeb(stdin) }),
      failed,
    ]);
  } catch (error) {
    if (error instanceof PluginProtocolMismatchError) throw error;
    // Remote errors and transport diagnostics can contain credentials or user messages.
    throw new Error(plugin.failure);
  } finally {
    clearTimeout(timer);
    await end();
  }
}
