// @archon-test-isolated
import { describe, expect, spyOn, test } from 'bun:test';
import * as childProcess from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as pluginProcess from '@archon/paths/plugin-process';
import { trackTempRoots } from '@archon/paths/test-utils';
import { inspectChatPlugin } from './inspect-chat-plugin';

const trackTempRoot = trackTempRoots();
const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";

describe.skipIf(process.platform === 'win32')('chat inspection cleanup', () => {
  function fixture(): string {
    const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-inspect-chat-')));
    const executable = join(root, "plugin ' launcher");
    const peer = join(root, 'peer.ts');
    writeFileSync(
      peer,
      `
import { createInterface } from 'node:readline';
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
    error: { code: -32000, message: 'secret-initialize-sentinel' } }) + '\\n');
});
input.on('close', () => process.exit(0));
`
    );
    writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(peer)}\n`, {
      mode: 0o755,
    });
    return executable;
  }

  async function expectInspection(executable: string): Promise<void> {
    const error: unknown = await inspectChatPlugin(executable).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('failed initialize');
    expect(String(error)).not.toContain('secret-initialize-sentinel');
    expect(String(error)).not.toContain('EPERM');
    expect(String(error)).not.toContain('cleanup failed');
  }

  /**
   * A plugin that runs `startup` before it reads stdin, answers initialize with a valid
   * descriptor, then runs `after`.
   */
  function loadable({ startup = '', after = '' }: { startup?: string; after?: string }): string {
    const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-inspect-chat-')));
    const peer = join(root, 'peer.ts');
    writeFileSync(
      peer,
      `
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
${startup}
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
    protocol: 'archon-chat/1', id: 'fixture', displayName: 'Fixture', version: '1',
    capabilities: { defaultWorkflowDispatch: 'background' },
    policy: { workspaceRetention: 'retain' } } }) + '\\n', () => { ${after} });
});
input.on('close', () => process.exit(0));
`
    );
    const executable = join(root, 'plugin');
    writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(peer)}\n`, {
      mode: 0o755,
    });
    return executable;
  }

  function recordSpawns(): { children: childProcess.ChildProcess[]; restore: () => void } {
    const nativeSpawn = childProcess.spawn;
    const children: childProcess.ChildProcess[] = [];
    const spawn = spyOn(childProcess, 'spawn').mockImplementation(
      new Proxy(nativeSpawn, {
        apply(target, _receiver, args: Parameters<typeof nativeSpawn>) {
          const child = target(...args);
          children.push(child);
          return child;
        },
      })
    );
    return { children, restore: () => spawn.mockRestore() };
  }

  test('loads a plugin that ended itself without signalling its reusable group id', async () => {
    const executable = loadable({ after: 'process.exit(0);' });
    const spawns = recordSpawns();
    const realStop = pluginProcess.stopOwnedGroup;
    const stop = spyOn(pluginProcess, 'stopOwnedGroup').mockImplementation(
      async (child, spawnedAt) => {
        const [plugin] = spawns.children;
        if (plugin.exitCode === null && plugin.signalCode === null) await once(plugin, 'exit');
        await realStop(child, spawnedAt);
      }
    );
    const kill = spyOn(process, 'kill');
    try {
      expect((await inspectChatPlugin(executable)).id).toBe('fixture');
      expect(stop).toHaveBeenCalledTimes(1);
      expect(kill.mock.calls.filter(([pid]) => pid < 0)).toEqual([]);
    } finally {
      kill.mockRestore();
      stop.mockRestore();
      spawns.restore();
    }
  });

  test('stops a process the plugin left running after the handshake', async () => {
    // The descendant would outlive the plugin if the handshake's close ended the plugin first.
    // It exists before the reply: one started while the stop is sent can escape it on macOS
    // (see stopOwnedGroup), which is not the behavior under test.
    const executable = loadable({
      startup: `const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
await new Promise(resolve => helper.once('spawn', resolve));`,
    });
    const spawns = recordSpawns();
    try {
      expect((await inspectChatPlugin(executable)).id).toBe('fixture');
      const [plugin] = spawns.children;
      if (plugin.pid === undefined) throw new Error('plugin did not spawn');
      expect(plugin.signalCode).toBe('SIGKILL');
      await pluginProcess.confirmProcessGroupsGone([plugin.pid], 5000);
    } finally {
      spawns.restore();
    }
  });

  test('preserves initialize diagnostics across repeated normal macOS inspections', async () => {
    const executable = fixture();
    for (let attempt = 0; attempt < (process.platform === 'darwin' ? 40 : 1); attempt++) {
      await expectInspection(executable);
    }
  });
});
