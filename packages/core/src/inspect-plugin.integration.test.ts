// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import * as childProcess from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as pluginProcess from '@archon/paths/plugin-process';
import type { PluginCheckFailure } from '@archon/paths/plugin-process';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  PluginProtocolMismatchError,
  PROVIDER_PLUGIN_PROTOCOL,
} from '@archon/provider-contract/plugin';
import { PluginCheckError } from './inspect-plugin';
import { chatKind, pluginKinds, providerKind, type PluginKind } from './test/plugin-kinds';

const nativeSpawn = childProcess.spawn;
const nativeSetTimeout = setTimeout;
const trackTempRoot = trackTempRoots();
const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
const repeats = process.platform === 'darwin' ? 40 : 1;

// The helper exists before the reply: one started while the stop is sent can escape it on macOS
// (see stopOwnedGroup), which is not the behavior under test.
const startHelper = `
const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
await new Promise(resolve => helper.once('spawn', resolve));`;

const newRoot = (): string => trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-inspect-plugin-')));

/** An executable that runs a TypeScript file, at a path that needs quoting. */
function launcher(peer: string, ...args: string[]): string {
  const executable = join(newRoot(), "plugin ' launcher");
  const command = [process.execPath, peer, ...args].map(quote).join(' ');
  writeFileSync(executable, `#!/bin/sh\nexec ${command}\n`, { mode: 0o755 });
  return executable;
}

/**
 * A plugin that runs `startup` before it reads stdin, then answers each request with `reply`
 * and runs `after`. Without a `reply` it never answers.
 */
function plugin({
  startup = '',
  reply,
  after = '',
}: {
  startup?: string;
  reply?: { result: unknown } | { error: unknown };
  after?: string;
}): string {
  const peer = join(newRoot(), 'peer.ts');
  const answer = `process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(line).id, ...${JSON.stringify(reply)} }) + '\\n',
    () => { ${after} });`;
  writeFileSync(
    peer,
    `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
${startup}
const input = createInterface({ input: process.stdin });
input.on('line', line => { ${reply ? answer : ''} });
input.on('close', () => process.exit(0));
`
  );
  return launcher(peer);
}

const validReply = (kind: PluginKind): { result: unknown } => ({
  result: kind.reply(kind.descriptor.protocol),
});

async function failureOf(inspection: Promise<unknown>): Promise<PluginCheckFailure> {
  const error: unknown = await inspection.then(
    () => new Error('the plugin was accepted'),
    (error: unknown) => error
  );
  if (!(error instanceof PluginCheckError)) throw error;
  expect(error.message).not.toContain('secret-initialize-sentinel');
  return error.failure;
}

describe.skipIf(process.platform === 'win32')('plugin inspection with real processes', () => {
  let children: childProcess.ChildProcess[] = [];

  beforeEach(() => {
    children = [];
    spyOn(childProcess, 'spawn').mockImplementation(
      new Proxy(nativeSpawn, {
        apply(target, _receiver, args: Parameters<typeof nativeSpawn>) {
          const child = target(...args);
          children.push(child);
          return child;
        },
      })
    );
  });
  afterEach(() => {
    mock.restore();
  });

  async function expectGroupGone(): Promise<void> {
    const pid = children[0]?.pid;
    if (pid === undefined) throw new Error('plugin did not spawn');
    await pluginProcess.confirmProcessGroupsGone([pid], 5000);
  }

  describe.each(pluginKinds)('$name', kind => {
    test('accepts a valid plugin and stops the process it left running', async () => {
      const executable = plugin({ startup: startHelper, reply: validReply(kind) });
      expect(await kind.inspect(executable)).toEqual(kind.descriptor);
      // The helper would outlive a plugin that the handshake's close had ended first.
      expect(children[0].signalCode).toBe('SIGKILL');
      await expectGroupGone();
    });

    test('refuses an invalid answer and stops the process the plugin left running', async () => {
      const executable = plugin({
        startup: startHelper,
        reply: { result: kind.reply('secret-initialize-sentinel') },
      });
      expect(await failureOf(kind.inspect(executable))).toEqual({ kind: 'invalid_answer' });
      await expectGroupGone();
    });

    test('refuses a plugin that never answers and stops the process it left running', async () => {
      const ready = join(newRoot(), 'ready');
      const executable = plugin({
        startup: `${startHelper}\nwriteFileSync(${JSON.stringify(ready)}, '');`,
      });
      let expire: (() => void) | undefined;
      spyOn(globalThis, 'setTimeout').mockImplementation(
        new Proxy(nativeSetTimeout, {
          apply(target, receiver, args: Parameters<typeof setTimeout>): unknown {
            if (args[1] === 10_000) expire = args[0] as () => void;
            return Reflect.apply(target, receiver, args);
          },
        })
      );
      const failure = failureOf(kind.inspect(executable));
      while (!existsSync(ready)) await Bun.sleep(5);
      expire?.();
      expect(await failure).toEqual({ kind: 'timed_out' });
      await expectGroupGone();
    });

    test('refuses a plugin that exits early', async () => {
      const executable = plugin({ startup: 'process.exit(3);' });
      expect(await failureOf(kind.inspect(executable))).toEqual({ kind: 'ended_early' });
      await expectGroupGone();
    });

    test('refuses a file that is missing or not executable', async () => {
      const missing = join(newRoot(), 'missing');
      expect(await failureOf(kind.inspect(missing))).toEqual({ kind: 'did_not_start' });
      const plain = join(newRoot(), 'plain');
      writeFileSync(plain, '#!/bin/sh\n', { mode: 0o644 });
      expect(await failureOf(kind.inspect(plain))).toEqual({ kind: 'did_not_start' });
      expect(children.filter(child => child.pid !== undefined)).toEqual([]);
    });
  });

  test('loads a plugin that ended itself without signalling its reusable group id', async () => {
    const executable = plugin({ reply: validReply(chatKind), after: 'process.exit(0);' });
    const realStop = pluginProcess.stopOwnedGroup;
    const stop = spyOn(pluginProcess, 'stopOwnedGroup').mockImplementation(
      async (child, spawnedAt) => {
        const [started] = children;
        if (started.exitCode === null && started.signalCode === null) await once(started, 'exit');
        await realStop(child, spawnedAt);
      }
    );
    const kill = spyOn(process, 'kill');
    expect(await chatKind.inspect(executable)).toEqual(chatKind.descriptor);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(kill.mock.calls.filter(([pid]) => pid < 0)).toEqual([]);
  });

  const mismatchedProvider = (): string =>
    launcher(join(import.meta.dir, 'providers/fixtures/process-provider.ts'), 'protocol');

  async function expectMismatch(executable: string): Promise<void> {
    const error: unknown = await providerKind.inspect(executable).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(PluginProtocolMismatchError);
    expect(error).toMatchObject({
      hostProtocol: PROVIDER_PLUGIN_PROTOCOL,
      pluginProtocol: PROVIDER_PLUGIN_PROTOCOL + 1,
    });
  }

  test('stops the plugin while it is still running, after the handshake ended', async () => {
    const realStop = pluginProcess.stopOwnedGroup;
    const stop = spyOn(pluginProcess, 'stopOwnedGroup').mockImplementation(
      async (child, spawnedAt) => {
        // A running leader keeps its group id ours; an exited one may have handed it on.
        await Bun.sleep(200);
        expect(child.exitCode).toBeNull();
        expect(child.signalCode).toBeNull();
        await realStop(child, spawnedAt);
      }
    );
    await expectMismatch(mismatchedProvider());
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('reports a remote error as a refusal across repeated macOS inspections', async () => {
    const executable = plugin({
      reply: { error: { code: -32000, message: 'secret-initialize-sentinel' } },
    });
    for (let attempt = 0; attempt < repeats; attempt++)
      expect(await failureOf(chatKind.inspect(executable))).toEqual({ kind: 'invalid_answer' });
  });

  test('reports a protocol mismatch across repeated macOS inspections', async () => {
    const executable = mismatchedProvider();
    for (let attempt = 0; attempt < repeats; attempt++) await expectMismatch(executable);
  });
});
