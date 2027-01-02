// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import * as childProcess from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { confirmProcessGroupsGone, type PluginCheckFailure } from '@archon/paths/plugin-process';
import { processHasExited, trackTempRoots } from '@archon/paths/test-utils';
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
const repeats = process.platform === 'darwin' ? 10 : 1;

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
    await confirmProcessGroupsGone([pid], 5000);
  }

  describe.each(pluginKinds)('$name', kind => {
    test('accepts a valid plugin and stops the process it left running', async () => {
      const executable = plugin({ startup: startHelper, reply: validReply(kind) });
      expect(await kind.inspect(executable)).toEqual(kind.descriptor);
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

    test('refuses at once a plugin that exits and leaves a child holding its output', async () => {
      const left = join(newRoot(), 'left');
      const executable = plugin({
        startup: `
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
writeFileSync(${JSON.stringify(left)}, String(child.pid));
process.exit(3);`,
      });
      const started = Date.now();
      expect(await failureOf(kind.inspect(executable))).toEqual({ kind: 'ended_early' });
      // The handshake's own limit is ten seconds.
      expect(Date.now() - started).toBeLessThan(8_000);
      expect(processHasExited(Number(readFileSync(left, 'utf8')))).toBe(true);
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

  test('accepts a plugin that answers and ends itself, across repeated macOS inspections', async () => {
    const executable = plugin({ reply: validReply(chatKind), after: 'process.exit(0);' });
    for (let attempt = 0; attempt < repeats; attempt++)
      expect(await chatKind.inspect(executable)).toEqual(chatKind.descriptor);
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
