// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as pluginProcess from '@archon/paths/plugin-process';
import { buildProviderSubprocessEnv } from '@archon/provider-contract';
import { PluginProtocolMismatchError } from '@archon/provider-contract/plugin';
import { PluginCheckError } from './inspect-plugin';
import { inspectChatPlugin } from './platforms/inspect-chat-plugin';
import { inspectProviderPlugin } from './providers/inspect-provider-plugin';
import { chatKind, pluginKinds, providerKind, type PluginKind } from './test/plugin-kinds';

const sentinel = 'secret-message-and-token';
const command = process.platform === 'win32' ? 'C:\\fixture.exe' : '/fixture';
const nativeSetTimeout = setTimeout;
let kind: PluginKind;
let mode = 'valid';
let child: EventEmitter & {
  pid: number;
  exitCode: null;
  signalCode: null;
  stdin: PassThrough;
  stdout: PassThrough;
};
let stopped = false;
let launched: { executable: string; args: string[]; env?: NodeJS.ProcessEnv } | undefined;
/** Fires the ten-second limit; set once the inspection has asked for it. */
let expire: (() => void) | undefined;

function answer(id: unknown): void {
  if (mode === 'timeout') return;
  if (mode === 'eof') {
    child.stdout.end();
    return;
  }
  if (mode === 'spawn-error') {
    child.emit('error', new Error(sentinel));
    return;
  }
  if (mode === 'stdin-error') {
    child.stdin.emit('error', new Error(sentinel));
    return;
  }
  const protocols: Record<string, number | string> = {
    invalid: sentinel,
    protocol: kind.otherProtocol,
  };
  const reply =
    mode === 'remote-error'
      ? { error: { code: -32000, message: sentinel, data: sentinel } }
      : { result: kind.reply(protocols[mode] ?? kind.descriptor.protocol) };
  child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\n');
}

function fakeSpawn(
  executable: string,
  args: string[],
  options: childProcess.SpawnOptions
): ReturnType<typeof childProcess.spawn> {
  expect(options.stdio).toEqual(['pipe', 'pipe', 'ignore']);
  expect(options.detached).toBe(process.platform !== 'win32');
  expect(options.windowsHide).toBe(true);
  launched = { executable, args, env: options.env };
  if (mode === 'spawn-throw') throw new Error(sentinel);
  child = Object.assign(new EventEmitter(), {
    pid: 42,
    exitCode: null,
    signalCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
  });
  child.stdin.on('data', data => {
    const request = JSON.parse(String(data));
    expect(request.method).toBe('initialize');
    answer(request.id);
  });
  return child as unknown as ReturnType<typeof childProcess.spawn>;
}

beforeEach(() => {
  mode = 'valid';
  stopped = false;
  expire = undefined;
  launched = undefined;
  spyOn(childProcess, 'spawn').mockImplementation(fakeSpawn as typeof childProcess.spawn);
  spyOn(pluginProcess, 'stopOwnedGroup').mockImplementation(async target => {
    expect(target).toBe(child);
    // Like a process that did not die, this one never closes.
    if (mode === 'cleanup-error') throw new Error(sentinel);
    stopped = true;
    child.emit('close');
  });
  spyOn(globalThis, 'setTimeout').mockImplementation(
    new Proxy(nativeSetTimeout, {
      apply(target, receiver, args: Parameters<typeof setTimeout>): unknown {
        if (args[1] === 10_000) expire = args[0] as () => void;
        return Reflect.apply(target, receiver, args);
      },
    })
  );
});
afterEach(() => {
  mock.restore();
});

describe.each(pluginKinds)('$name plugin inspection', current => {
  beforeEach(() => {
    kind = current;
  });

  test('returns a validated descriptor only after child cleanup', async () => {
    expect(await kind.inspect(command)).toEqual(kind.descriptor);
    expect(stopped).toBe(true);
    expect(child.stdin.destroyed).toBe(true);
    expect(child.stdout.destroyed).toBe(true);
  });

  test('names both protocols when the plugin speaks another one', async () => {
    mode = 'protocol';
    const error: unknown = await kind.inspect(command).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(PluginProtocolMismatchError);
    expect(String(error)).toContain(
      `plugin speaks protocol ${kind.otherProtocol}; this Archon speaks protocol ${kind.descriptor.protocol}`
    );
    expect(stopped).toBe(true);
  });

  test.each([
    ['invalid', { kind: 'invalid_answer' }],
    ['remote-error', { kind: 'invalid_answer' }],
    ['eof', { kind: 'ended_early' }],
    ['stdin-error', { kind: 'ended_early' }],
    ['spawn-throw', { kind: 'did_not_start' }],
    ['spawn-error', { kind: 'did_not_start' }],
    ['timeout', { kind: 'timed_out' }],
    ['cleanup-error', { kind: 'not_stopped', pid: 42 }],
  ] as const)('fails safely on %s', async (failure, expected) => {
    mode = failure;
    const inspection = kind.inspect(command);
    if (failure === 'timeout') {
      if (!expire) throw new Error('the inspection set no ten-second limit');
      expire();
    }
    const error: unknown = await inspection.catch((error: unknown) => error);
    if (!(error instanceof PluginCheckError)) throw error;
    expect(error.failure).toEqual(expected);
    // Nothing the plugin or the transport said is in the message or reachable from the error.
    expect(error.message).toContain(command);
    expect(error.message).not.toContain(sentinel);
    expect(error.cause).toBeUndefined();
    if (failure !== 'spawn-throw') {
      expect(child.stdin.destroyed).toBe(true);
      expect(child.stdout.destroyed).toBe(true);
      expect(stopped).toBe(failure !== 'cleanup-error');
    }
  });
});

test('a chat plugin gets its configured arguments and the inherited environment', async () => {
  kind = chatKind;
  await inspectChatPlugin(command, '--workspace', 'two words');
  expect(launched).toMatchObject({ executable: command, args: ['--workspace', 'two words'] });
  expect(launched?.env).toBeUndefined();
});

test('a provider plugin gets no arguments and the provider subprocess environment', async () => {
  kind = providerKind;
  await inspectProviderPlugin(command);
  expect(launched).toEqual({ executable: command, args: [], env: buildProviderSubprocessEnv({}) });
});

test('a command that is not an absolute path is refused before anything starts', async () => {
  for (const { inspect } of pluginKinds)
    await expect(inspect('plugin')).rejects.toThrow('absolute executable path');
  expect(launched).toBeUndefined();
});
