import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { stdinKeptOpen, stopOwnedGroup, validateCommand } from '@archon/paths/plugin-process';
import { buildProviderSubprocessEnv } from '@archon/provider-contract';
import {
  connectProvider,
  PluginProtocolMismatchError,
  type ProviderPluginDescriptor,
} from '@archon/provider-contract/plugin';

export async function inspectProviderPlugin(executable: string): Promise<ProviderPluginDescriptor> {
  const invalid = validateCommand(executable);
  if (invalid) throw new Error(invalid);
  const spawnedAt = Date.now();
  const child = spawn(executable, [], {
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: buildProviderSubprocessEnv({}),
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = new Promise<void>(resolve => {
    child.once('close', () => resolve());
  });
  child.on('error', () => undefined);
  child.stdin.on('error', () => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('initialize timed out'));
      }, 10_000);
    });
    const connection = await Promise.race([
      connectProvider({
        readable: Readable.toWeb(child.stdout),
        writable: stdinKeptOpen(child.stdin),
      }),
      timeout,
    ]);
    return connection.descriptor;
  } catch (error) {
    if (error instanceof PluginProtocolMismatchError) throw error;
    // Plugin-controlled errors can contain credentials or message excerpts.
    throw new Error(`Provider plugin ${executable} failed initialize; no provider was installed`);
  } finally {
    clearTimeout(timer);
    try {
      await stopOwnedGroup(child, spawnedAt);
    } finally {
      child.stdin.destroy();
      child.stdout.destroy();
      await closed;
    }
  }
}
