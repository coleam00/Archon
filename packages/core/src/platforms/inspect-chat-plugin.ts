import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { inspectChat, type ChatPluginDescriptor } from '@archon/chat-contract';
import { stdinKeptOpen, stopOwnedGroup, validateCommand } from '@archon/paths/plugin-process';
import { PluginProtocolMismatchError } from '@archon/provider-contract/plugin';

export async function inspectChatPlugin(
  executable: string,
  ...args: string[]
): Promise<ChatPluginDescriptor> {
  const failure = (): Error => new Error(`Chat plugin ${executable} failed initialize`);
  if (validateCommand(executable)) throw failure();
  let child;
  const spawnedAt = Date.now();
  try {
    child = spawn(executable, args, {
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch {
    throw failure();
  }
  const pid = child.pid;
  const closed = new Promise<void>(resolve => {
    child.once('close', () => resolve());
  });
  let rejectProcess: (error: Error) => void = () => undefined;
  const processFailure = new Promise<never>((_, reject) => {
    rejectProcess = reject;
  });
  child.on('error', () => {
    rejectProcess(failure());
  });
  child.stdin.on('error', () => {
    rejectProcess(failure());
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = async (): Promise<void> => {
    try {
      await stopOwnedGroup(child, spawnedAt);
    } catch {
      throw new Error(`Chat plugin ${executable}: process cleanup failed (pid ${String(pid)})`);
    } finally {
      child.stdin.destroy();
      child.stdout.destroy();
    }
    await closed;
  };
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(failure());
      }, 10_000);
    });
    return await Promise.race([
      inspectChat({
        readable: Readable.toWeb(child.stdout),
        writable: stdinKeptOpen(child.stdin),
      }),
      processFailure,
      timeout,
    ]);
  } catch (error) {
    if (error instanceof PluginProtocolMismatchError) throw error;
    // Remote errors and transport diagnostics can contain credentials or user messages.
    throw failure();
  } finally {
    clearTimeout(timer);
    await cleanup();
  }
}
