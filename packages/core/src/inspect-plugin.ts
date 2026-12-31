import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { stdinKeptOpen, stopOwnedGroup } from '@archon/paths/plugin-process';
import { PluginProtocolMismatchError, type PluginIO } from '@archon/provider-contract/plugin';

/**
 * Start a plugin executable Archon has not run before, run `handshake` against it and stop it.
 *
 * The plugin is kept running until the stop, so its process group is still ours to signal.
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
    throw new Error(plugin.failure);
  }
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
  const stop = async (): Promise<void> => {
    try {
      await stopOwnedGroup(child, spawnedAt);
    } catch {
      throw new Error(`${plugin.label}: process cleanup failed (pid ${String(pid)})`);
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
    if (error instanceof PluginProtocolMismatchError) throw error;
    // Remote errors and transport diagnostics can contain credentials or user messages.
    throw new Error(plugin.failure);
  } finally {
    clearTimeout(timer);
    await stop();
  }
}
