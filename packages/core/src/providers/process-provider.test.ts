import { expect, test, spyOn } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as paths from '@archon/paths';
import { processHasExited, removeTempTree, testTimeout } from '@archon/paths/test-utils';
import {
  buildProviderSubprocessEnv,
  MAINTAINED_PROVIDER_IDS,
  type ProviderChunk,
  type TurnProcesses,
} from '@archon/provider-contract';
import { runProviderConformance } from '@archon/provider-contract/conformance';
import {
  PROVIDER_PLUGIN_PROTOCOL,
  PluginProtocolMismatchError,
  PluginRemoteError,
  providerPluginDescriptorSchema,
} from '@archon/provider-contract/plugin';
import { ProcessAgentProvider, ProviderPluginExitedError } from './process-provider';
import { processProviderRegistration } from './process-registration';
import { descriptor, chunks, invalidMessages } from './fixtures/process-provider-data';

const processLog = paths.createLogger('core.provider-process');
const providerLog = paths.createLogger(`provider.${descriptor.id}`);
const realCreateLogger = paths.createLogger;
spyOn(paths, 'createLogger').mockImplementation(module =>
  module === 'core.provider-process'
    ? processLog
    : module === `provider.${descriptor.id}`
      ? providerLog
      : realCreateLogger(module)
);

const fixture = join(import.meta.dir, 'fixtures/process-provider.ts');
const provider = (mode = 'normal', path?: string) =>
  processProviderRegistration(descriptor, [
    process.execPath,
    fixture,
    mode,
    ...(path ? [path] : []),
  ]).factory();
/**
 * A provider whose exit grace is 100 ms instead of 10 s, for tests that need the grace to run
 * out: what they prove is that the process is killed when it does, not how long it lasts.
 */
const shortGraceProvider = (mode: string, path: string) =>
  new ProcessAgentProvider(
    providerPluginDescriptorSchema.parse(descriptor),
    [process.execPath, fixture, mode, path],
    'installed',
    100
  );
async function collect(stream: AsyncIterable<ProviderChunk>): Promise<ProviderChunk[]> {
  const output: ProviderChunk[] = [];
  for await (const chunk of stream) output.push(chunk);
  return output;
}

test('registration runs a real process, preserving chunks and exiting after settled', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'archon-provider-complete-'));
  try {
    const file = join(directory, 'pid');
    expect(await collect(provider('record-pid', file).sendQuery('turn', tmpdir()))).toEqual(chunks);
    expect(processHasExited(Number(readFileSync(file, 'utf8')))).toBe(true);
  } finally {
    await removeTempTree(directory);
  }
});

test('process conforms, including real background state and typed failure', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'archon-provider-background-'));
  const file = join(directory, 'state');
  const turn = { name: 'process turn', run: () => provider().sendQuery('turn', tmpdir()) };
  const background = {
    name: 'background',
    async *run() {
      rmSync(`${file}.ack`, { force: true });
      for await (const chunk of provider('background', file).sendQuery('turn', tmpdir())) {
        yield chunk;
        if (chunk.type === 'result') writeFileSync(`${file}.ack`, 'result observed');
      }
    },
    runtimeStatus: (): 'running' | 'completed' =>
      readFileSync(file, 'utf8') === 'completed' ? 'completed' : 'running',
  };
  try {
    expect(
      await runProviderConformance({
        capabilities: descriptor.capabilities,
        turns: [turn],
        backgroundCases: [background],
        failureCases: [
          {
            name: 'auth',
            expected: 'auth',
            evidence: 'HTTP 401',
            run: () => provider().sendQuery('failure', tmpdir()),
          },
        ],
      })
    ).toEqual([]);
  } finally {
    await removeTempTree(directory);
  }
});

test.each(['host', 'container'] as const)(
  'provider receives the %s execution environment',
  async kind => {
    const options = {
      env: { PROCESS_CANARY: 'request-value' },
      execContext: kind === 'host' ? { kind } : { kind, containerId: 'test' },
    };
    process.env.PROCESS_HOST_CANARY = 'host-value';
    try {
      const result = await collect(provider('env').sendQuery('turn', tmpdir(), undefined, options));
      expect(result[0].type).toBe('result');
      if (result[0].type !== 'result') throw new Error('missing result');
      const expected = kind === 'container' ? options.env : buildProviderSubprocessEnv(options);
      const actual = JSON.parse(result[0].text ?? '{}') as Record<string, unknown>;
      const missing = Object.entries(expected).filter(
        // The shell that starts an owned tree sets `_` itself, and the one on macOS drops `OLDPWD`.
        ([key, value]) =>
          !['_', 'OLDPWD'].includes(key) && value !== undefined && actual[key] !== value
      );
      expect(missing.map(([key]) => key)).toEqual([]);
      expect(actual.PROCESS_CANARY).toBe('request-value');
      expect('PROCESS_HOST_CANARY' in actual).toBe(kind === 'host');
    } finally {
      delete process.env.PROCESS_HOST_CANARY;
    }
  }
);

test('cancel kills the child tree even while the consumer is suspended', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'archon-provider-tree-'));
  const pidFile = join(directory, 'pids');
  const abort = new AbortController();
  const turn = shortGraceProvider('tree', pidFile).sendQuery('turn', tmpdir(), undefined, {
    abortSignal: abort.signal,
  });
  try {
    expect((await turn.next()).value).toEqual({ type: 'state_update', state: 'running' });
    const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as number[];
    expect(pids.some(processHasExited)).toBe(false);
    abort.abort();
    for (let i = 0; i < 200 && !pids.every(processHasExited); i++) await Bun.sleep(25);
    expect(pids.every(processHasExited)).toBe(true);
    expect(existsSync(`${pidFile}.cancelled`)).toBe(true);
    expect(await collect(turn)).toEqual([]);
  } finally {
    await turn.return(undefined);
    await removeTempTree(directory);
  }
});

test('early consumer return kills the tree', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'archon-provider-return-'));
  try {
    const file = join(directory, 'pids');
    const turn = provider('tree', file).sendQuery('turn', tmpdir());
    await turn.next();
    const pids = JSON.parse(readFileSync(file, 'utf8')) as number[];
    await turn.return(undefined);
    for (let i = 0; i < 120 && !pids.every(processHasExited); i++) await Bun.sleep(25);
    expect(pids.every(processHasExited)).toBe(true);
  } finally {
    await removeTempTree(directory);
  }
});

test('crash fails without settled and redacts split stderr in errors and logs', async () => {
  const secret = 'delivered-credential-value';
  const debug = spyOn(processLog, 'debug').mockImplementation(() => {});
  const output: ProviderChunk[] = [];
  try {
    let failure: unknown;
    try {
      for await (const chunk of provider('crash').sendQuery(
        'private message\nsecond private line',
        tmpdir(),
        undefined,
        {
          env: { TEST_CREDENTIAL: secret, REQUEST_AUTH: 'sëcrét' },
          protectedEnvKeys: ['REQUEST_AUTH'],
        }
      ))
        output.push(chunk);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ProviderPluginExitedError);
    if (!(failure instanceof ProviderPluginExitedError)) throw failure;
    expect(failure.exitCode).toBe(7);
    expect(failure.stderr).toContain('[REDACTED]');
    expect(failure.message).not.toContain(secret);
    expect(failure.message).not.toContain('private message');
    expect(failure.message).not.toContain('sëcrét');
    expect(output.map(chunk => chunk.type)).toEqual(['state_update']);
    expect(JSON.stringify(debug.mock.calls)).toContain('stderrBytes');
    expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(debug.mock.calls)).not.toContain('sëcrét');
    expect(JSON.stringify(debug.mock.calls)).not.toContain('private message');
  } finally {
    debug.mockRestore();
  }
});

/** A query whose processes are observed, as the engine observes an attempt's. */
function observed(runtime: ProcessAgentProvider, abortSignal?: AbortSignal) {
  const seen: TurnProcesses[] = [];
  const turn = runtime.sendQuery('turn', tmpdir(), undefined, {
    env: { ARCHON_NODE_EXECUTION: `test-${randomUUID()}` },
    onProcesses: processes => seen.push(processes),
    ...(abortSignal ? { abortSignal } : {}),
  });
  return { turn, processes: () => seen[0] };
}

test(
  'after a crash, a child outside the host group is named and left alone, and ended on Windows',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'archon-provider-leftover-'));
    const file = join(directory, 'pids');
    const { turn, processes } = observed(shortGraceProvider('crash-with-children', file));
    let pids: number[] = [];
    try {
      await expect(collect(turn)).rejects.toBeInstanceOf(ProviderPluginExitedError);
      pids = JSON.parse(readFileSync(file, 'utf8')) as number[];
      const [inGroup, detached] = pids;
      const running = await processes().running();
      // On Windows a detached child is still in the host's job.
      const ended = process.platform === 'win32';
      expect(running).toEqual(ended ? [] : [detached]);
      // What was ended can, on Windows, still answer to its PID for a moment.
      const ending = ended ? pids : [inGroup];
      const deadline = Date.now() + 5000;
      while (!ending.every(processHasExited) && Date.now() < deadline) await Bun.sleep(25);
      expect(processHasExited(inGroup)).toBe(true);
      expect(processHasExited(detached)).toBe(ended);
      for (const pid of running) process.kill(pid, 'SIGKILL');
      expect(await processes().running()).toEqual([]);
    } finally {
      for (const pid of pids) if (!processHasExited(pid)) process.kill(pid, 'SIGKILL');
      processes().release();
      await removeTempTree(directory);
    }
  },
  testTimeout(20_000)
);

test('an abandoned turn is answered for only once its host has stopped', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'archon-provider-abandoned-'));
  const file = join(directory, 'pids');
  const abort = new AbortController();
  const { turn, processes } = observed(shortGraceProvider('tree', file), abort.signal);
  try {
    await turn.next();
    const pids = JSON.parse(readFileSync(file, 'utf8')) as number[];
    // What an idle timeout does: it aborts and does not wait for the pending chunk.
    const pending = turn.next();
    const running = processes().running();
    expect(pids.some(processHasExited)).toBe(false);
    abort.abort();
    expect(await running).toEqual([]);
    expect(pids.every(processHasExited)).toBe(true);
    await pending;
  } finally {
    processes().release();
    await removeTempTree(directory);
  }
});

test('installed plugin descriptor mismatch keeps the update message and refuses the session', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'archon-provider-descriptor-'));
  try {
    const file = join(directory, 'session');
    for (const id of [descriptor.id, ...MAINTAINED_PROVIDER_IDS]) {
      const runtime = processProviderRegistration({ ...descriptor, id }, [
        process.execPath,
        fixture,
        'mismatch',
        file,
        id,
      ]).factory();
      await expect(
        collect(runtime.sendQuery('turn', tmpdir(), undefined, { env: { WORKFLOW_ID: 'run-id' } }))
      ).rejects.toEqual(
        new Error(
          `Provider plugin ${id} changed since install; run archon plugin update for this plugin`
        )
      );
      expect(existsSync(file)).toBe(false);
    }
  } finally {
    await removeTempTree(directory);
  }
});

test('source descriptor mismatch without a run names restart advice', async () => {
  const runtime = processProviderRegistration(
    { ...descriptor, id: 'claude' },
    [process.execPath, fixture, 'mismatch', '', 'claude'],
    'source'
  ).factory();
  const signal = new AbortController().signal;
  for (const operation of [
    () => collect(runtime.sendQuery('turn', tmpdir())),
    () => runtime.checkCredential({ env: {}, signal }),
    () => runtime.diagnose?.({ signal }),
    () => runtime.listModels({ scope: 'install', env: {}, signal }),
    () => runtime.resolveCredentialModel?.({ cwd: tmpdir() }),
  ]) {
    await expect(operation()).rejects.toEqual(
      new Error(
        'The Archon process is running older code than the checkout (built-in provider claude); restart the Archon process'
      )
    );
  }
});

test('credential status and model resolution use fresh provider processes', async () => {
  const runtime = provider();
  expect(await runtime.resolveCredentialModel?.({ cwd: tmpdir() })).toBe('openai/native-model');
  expect(
    await runtime.checkCredential({
      env: { TEST_CREDENTIAL: 'present-value' },
      signal: new AbortController().signal,
    })
  ).toEqual({ state: 'usable', source: 'native' });
  expect(
    await runtime.checkCredential({
      env: { TEST_CREDENTIAL: '' },
      signal: new AbortController().signal,
    })
  ).toEqual({ state: 'not_connected', source: 'native' });
});

test(
  'credential check abort terminates the process',
  async () => {
    await expect(
      provider('hung-check').checkCredential({ env: {}, signal: AbortSignal.timeout(100) })
    ).rejects.toThrow();
  },
  testTimeout(18_000)
);

test('abort while a settled child is closing does not deliver settled', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'archon-provider-closing-'));
  const file = join(directory, 'closing');
  const abort = new AbortController();
  const turn = provider('slow-exit', file).sendQuery('turn', tmpdir(), undefined, {
    abortSignal: abort.signal,
  });
  try {
    for (let i = 0; i < chunks.length - 1; i++)
      expect((await turn.next()).value).toEqual(chunks[i]);
    const terminal = turn.next();
    for (let i = 0; i < 100 && !existsSync(file); i++) await Bun.sleep(5);
    expect(existsSync(file)).toBe(true);
    const pids = JSON.parse(readFileSync(`${file}.pids`, 'utf8')) as number[];
    expect(pids.some(processHasExited)).toBe(false);
    abort.abort();
    expect((await terminal).done).toBe(true);
    for (let i = 0; i < 120 && !pids.every(processHasExited); i++) await Bun.sleep(25);
    expect(pids.every(processHasExited)).toBe(true);
  } finally {
    await turn.return(undefined);
    await removeTempTree(directory);
  }
});

// Every operation reaches the same `failure()` branch for a closed transport, so the
// credential check stands for all of them.
test('live transport EOF terminates the provider process', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'archon-provider-eof-'));
  const file = join(directory, 'pid');
  const runtime = shortGraceProvider('live-eof', file);
  let watchdogFired = false;
  const watchdog = setTimeout(() => {
    watchdogFired = true;
    if (existsSync(file)) process.kill(Number(readFileSync(file, 'utf8')), 'SIGKILL');
  }, 5_000);
  try {
    await expect(
      runtime.checkCredential({ env: {}, signal: new AbortController().signal })
    ).rejects.toBeInstanceOf(ProviderPluginExitedError);
    expect(watchdogFired).toBe(false);
    expect(processHasExited(Number(readFileSync(file, 'utf8')))).toBe(true);
  } finally {
    clearTimeout(watchdog);
    if (existsSync(file)) {
      const pid = Number(readFileSync(file, 'utf8'));
      if (!processHasExited(pid)) process.kill(pid, 'SIGKILL');
    }
    await removeTempTree(directory);
  }
});

test('a resume ID reaches the provider across the real process boundary', async () => {
  expect(await collect(provider('resume').sendQuery('turn', tmpdir(), 'previous-session'))).toEqual(
    [{ type: 'result', sessionId: 'previous-session' }, { type: 'settled' }]
  );
});

test('credential crash diagnostics withhold short custom credential values', async () => {
  const debug = spyOn(processLog, 'debug').mockImplementation(() => {});
  try {
    let failure: unknown;
    try {
      await provider('credential-crash').checkCredential({
        env: { CUSTOM_CREDENTIAL: '§' },
        signal: new AbortController().signal,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ProviderPluginExitedError);
    if (!(failure instanceof ProviderPluginExitedError)) throw failure;
    expect(failure.exitCode).toBe(7);
    expect(failure.message).not.toContain('§');
    expect(JSON.stringify(debug.mock.calls)).not.toContain('§');
  } finally {
    debug.mockRestore();
  }
});

test('container request env does not replace the plugin host environment', async () => {
  process.env.PROCESS_HOST_CANARY = 'host-value';
  try {
    const result = await collect(
      provider('plugin-env').sendQuery('turn', tmpdir(), undefined, {
        execContext: { kind: 'container', containerId: 'test' },
        env: { PROCESS_CANARY: 'container-value', PATH: 'container-path' },
      })
    );
    expect(result[0].type).toBe('result');
    if (result[0].type !== 'result') throw new Error('missing result');
    expect(JSON.parse(result[0].text ?? '{}')).toEqual({
      host: 'host-value',
      path: process.env.PATH,
      home: process.env.ARCHON_HOME,
      installHome: process.env.ARCHON_INSTALL_HOME,
      gitCredential: '',
    });
  } finally {
    delete process.env.PROCESS_HOST_CANARY;
  }
});

test("the host's own git credential reaches no provider process, and a request's does", async () => {
  const saved = process.env.ARCHON_GIT_CREDENTIAL;
  process.env.ARCHON_GIT_CREDENTIAL = 'engine.host-secret';
  const seen = async (env: Record<string, string>): Promise<unknown> => {
    const [result] = await collect(
      provider('plugin-env').sendQuery('turn', tmpdir(), undefined, { env })
    );
    if (result?.type !== 'result') throw new Error('missing result');
    return (JSON.parse(result.text ?? '{}') as Record<string, unknown>).gitCredential;
  };
  try {
    expect(await seen({})).toBe('');
    expect(await seen({ ARCHON_GIT_CREDENTIAL: 'turn-1.secret' })).toBe('turn-1.secret');
  } finally {
    if (saved === undefined) delete process.env.ARCHON_GIT_CREDENTIAL;
    else process.env.ARCHON_GIT_CREDENTIAL = saved;
  }
});

// An agent node's request env blanks ARCHON_HOME and carries the home (agentArchonHomeEnv).
// The provider process is the agent's provider on every maintained id and in both
// execution contexts, so it must not see the install's home either.
test.each(
  MAINTAINED_PROVIDER_IDS.flatMap(id => (['host', 'container'] as const).map(kind => [id, kind]))
)("%s's %s provider process gets the agent's blank ARCHON_HOME", async (id, kind) => {
  const parentHome = process.env.ARCHON_HOME;
  expect(parentHome).toBeTruthy();
  const result = await collect(
    processProviderRegistration({ ...descriptor, id }, [
      process.execPath,
      fixture,
      'plugin-env',
      id,
    ])
      .factory()
      .sendQuery('turn', tmpdir(), undefined, {
        execContext: kind === 'host' ? { kind } : { kind, containerId: 'test' },
        env: { ARCHON_HOME: '', ARCHON_INSTALL_HOME: parentHome ?? '', PROCESS_CANARY: 'request' },
      })
  );
  if (result[0]?.type !== 'result') throw new Error('missing result');
  const env = JSON.parse(result[0].text ?? '{}') as Record<string, string | undefined>;
  expect(env.home).toBe('');
  expect(env.installHome).toBe(parentHome);
  // A container turn's other request values stay out of the host process.
  expect(env.container).toBe(kind === 'host' ? 'request' : undefined);
});

test('provider logs preserve severity and withhold arbitrary content', async () => {
  const info = spyOn(providerLog, 'info').mockImplementation(() => {});
  const warn = spyOn(providerLog, 'warn').mockImplementation(() => {});
  const previous = process.env.CONTAINER_TOKEN;
  process.env.CONTAINER_TOKEN = 'host-credential';
  try {
    await collect(
      provider('logs').sendQuery(
        'private message container-credential\nsecond private line',
        tmpdir(),
        undefined,
        {
          execContext: { kind: 'container', containerId: 'test' },
          env: {
            CONTAINER_TOKEN: 'container-credential',
            CUSTOM_AUTH: '§',
            NUMERIC_TOKEN: '12345678',
          },
          systemPrompt: 'private system guidance',
          protectedEnvKeys: ['CUSTOM_AUTH'],
        }
      )
    );
    expect(warn.mock.calls).toEqual([[{ failureClass: 'auth' }, 'provider.plugin.log']]);
    expect(info.mock.calls).toEqual([]);
  } finally {
    info.mockRestore();
    warn.mockRestore();
    if (previous === undefined) delete process.env.CONTAINER_TOKEN;
    else process.env.CONTAINER_TOKEN = previous;
  }
});

test('information hooks round-trip through fresh processes and close them', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'archon-provider-information-'));
  try {
    const file = join(directory, 'pid');
    const runtime = provider('record-pid', file);
    expect(
      await runtime.diagnose?.({
        signal: new AbortController().signal,
        assistantConfig: { model: 'fixture/model', omitted: undefined },
      })
    ).toEqual({
      checks: [
        {
          id: 'config',
          label: 'Configuration',
          status: 'ok',
          message: 'Configuration inspected',
          remedy: 'Select a model',
        },
      ],
    });
    const firstPid = Number(readFileSync(file, 'utf8'));
    expect(processHasExited(firstPid)).toBe(true);
    expect(
      await runtime.listModels({ scope: 'install', env: {}, signal: new AbortController().signal })
    ).toEqual({
      state: 'models',
      models: [
        { id: 'fixture/model', label: 'Fixture model', reasoningLevels: ['low', 'high'] },
        { id: 'fixture/other', label: 'Other fixture model' },
      ],
    });
    const secondPid = Number(readFileSync(file, 'utf8'));
    expect(secondPid).not.toBe(firstPid);
    expect(processHasExited(secondPid)).toBe(true);
  } finally {
    await removeTempTree(directory);
  }
});

test("a user-scope listing starts the plugin with the user's env and sends their credentials", async () => {
  expect(
    await provider().listModels({
      scope: 'user',
      env: { USER_LIST_KEY: 'user-env-value' },
      protectedEnvKeys: ['USER_LIST_KEY'],
      userCredentialEnvKeys: ['USER_LIST_KEY'],
      userCredentials: [{ vendor: 'openai', kind: 'api_key', key: 'user-key' }],
      signal: new AbortController().signal,
    })
  ).toEqual({
    state: 'models',
    models: [
      { id: 'openai/api_key', label: 'openai' },
      // Read from the plugin's own process env: the value never crossed as request data.
      { id: 'env/USER_LIST_KEY', label: 'user-env-value' },
    ],
  });
});

test('diagnostic hook errors withhold plugin prose and stderr', async () => {
  const debug = spyOn(processLog, 'debug').mockImplementation(() => {});
  try {
    const error: unknown = await provider('information-crash')
      .diagnose?.({ signal: new AbortController().signal })
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(PluginRemoteError);
    if (!(error instanceof PluginRemoteError)) throw error;
    expect(error.code).toBe(-32603);
    expect(error.message).toContain('request failed (RPC -32603)');
    expect(error.message).not.toContain('private message and token');
    expect(error.data).toBeUndefined();
    expect(JSON.stringify(debug.mock.calls)).not.toContain('private message and token');
  } finally {
    debug.mockRestore();
  }
});

test('a plugin on another protocol fails naming both versions', async () => {
  const error: unknown = await collect(provider('protocol').sendQuery('turn', '/')).catch(
    (error: unknown) => error
  );
  expect(error).toBeInstanceOf(PluginProtocolMismatchError);
  expect(error).toMatchObject({
    hostProtocol: PROVIDER_PLUGIN_PROTOCOL,
    pluginProtocol: PROVIDER_PLUGIN_PROTOCOL + 1,
  });
});

test.each(['models', 'diagnose'] as const)(
  'a caller cancellation stops a stalled %s process by its recorded PID',
  async operation => {
    const directory = mkdtempSync(join(tmpdir(), 'archon-models-cancel-'));
    const file = join(directory, 'pid');
    const abort = new AbortController();
    const runtime = provider(operation === 'models' ? 'hung-models' : 'hung-diagnose', file);
    try {
      const pending =
        operation === 'models'
          ? runtime.listModels({ scope: 'install', env: {}, signal: abort.signal })
          : runtime.diagnose?.({ signal: abort.signal });
      for (let attempt = 0; attempt < 200 && !existsSync(file); attempt++) await Bun.sleep(10);
      expect(existsSync(file)).toBe(true);
      abort.abort(new Error('model list cancelled'));
      await expect(pending).rejects.toThrow();
      expect(processHasExited(Number(readFileSync(file, 'utf8')))).toBe(true);
    } finally {
      abort.abort();
      await removeTempTree(directory);
    }
  },
  testTimeout(18_000)
);

test('Claude resume and fork retain per-query cost across fresh processes and factory lookups', async () => {
  const { descriptor: claude } = await import('@archon/providers/claude/descriptor');
  const directory = mkdtempSync(join(tmpdir(), 'claude-process-spend-'));
  // The pinned host binary only has to pass the node-start version check: the fixture
  // process answers the query itself and never spawns it.
  const claudeBinaryPath = join(directory, 'claude');
  writeFileSync(claudeBinaryPath, '#!/bin/sh\necho "2.1.354 (Claude Code)"\n', { mode: 0o755 });
  const registration = () =>
    processProviderRegistration(claude, [
      process.execPath,
      join(import.meta.dir, '../../../providers/src/claude/fixtures/process-spend.ts'),
    ]);
  async function resultOf(resume?: string, forkSession = false) {
    const output = await collect(
      registration()
        .factory()
        .sendQuery('turn', directory, resume, {
          forkSession,
          env: { CLAUDE_CONFIG_DIR: directory },
          assistantConfig: { claudeBinaryPath },
        })
    );
    const result = output.find(chunk => chunk.type === 'result');
    if (!result || result.type !== 'result') throw new Error('missing Claude result');
    expect(result.isError).not.toBe(true);
    return result;
  }
  try {
    const fresh = await resultOf();
    expect(fresh.cost).toBe(0.13);
    const fork = await resultOf(fresh.sessionId, true);
    expect(fork.sessionId).not.toBe(fresh.sessionId);
    expect(fork.cost).toBeCloseTo(0.22, 10);
    const resumed = await resultOf(fresh.sessionId);
    expect(resumed.cost).toBeCloseTo(0.22, 10);
    expect(new Set([fresh.text, fork.text, resumed.text]).size).toBe(3);
    const child = await resultOf(fork.sessionId);
    expect(child.cost).toBe(0);
    const unseen = await resultOf('20000000-0000-4000-8000-000000000001');
    expect(unseen.cost).toBeUndefined();
    const invalidId = '20000000-0000-4000-8000-000000000002';
    writeFileSync(
      join(directory, 'projects', 'custom-project-slug', invalidId + '.jsonl'),
      JSON.stringify({ type: 'cost-state', sessionId: invalidId, totalCostUSD: 0.13 })
    );
    const invalid = await resultOf(invalidId);
    expect(invalid.cost).toBeUndefined();
  } finally {
    await removeTempTree(directory);
  }
});

test.each([
  ['invalid-message', 'json', 'malformed JSON', 'unknown'],
  [
    'invalid-message',
    'payload',
    'invalid payload (chunk.name: invalid_type, expected string)',
    '_archon/chunk',
  ],
  // On Windows the line never reaches the host once the fixture plugin exits (CI saw EOF
  // without it), so the post-exit case runs only where the inheriting process keeps stdout open.
  ...(process.platform === 'win32'
    ? []
    : ([['invalid-message-after-exit', 'json', 'malformed JSON', 'unknown']] as const)),
] as const)(
  '%s: an invalid %s plugin message surfaces content-free evidence in the error and log',
  async (mode, variant, detail, message) => {
    const error = spyOn(processLog, 'error').mockImplementation(() => {});
    try {
      let failure: unknown;
      try {
        await collect(provider(mode, variant).sendQuery('turn', tmpdir()));
      } catch (caught) {
        failure = caught;
      }
      if (!(failure instanceof Error)) throw new Error('expected the turn to fail');
      const bytes = new TextEncoder().encode(invalidMessages[variant]).byteLength;
      expect(failure.message).toMatch(
        /^Provider plugin process-fixture protocol failed at line \d+ \(invalid_message\): /
      );
      expect(failure.message).toContain(
        `${detail} [message ${message}, ${String(bytes)} bytes, plugin version ${descriptor.version}]`
      );
      expect(error.mock.calls).toEqual([
        [
          {
            provider: descriptor.id,
            line: expect.any(Number),
            reason: 'invalid_message',
            detail,
            messageBytes: bytes,
            message,
            pluginVersion: descriptor.version,
          },
          'provider.plugin.protocol_failed',
        ],
      ]);
      expect(failure.message).not.toContain('private-line-secret');
      expect(JSON.stringify(error.mock.calls)).not.toContain('private-line-secret');
    } finally {
      error.mockRestore();
    }
  }
);

test('provider logs dispatch at the plugin severity', async () => {
  const warn = spyOn(providerLog, 'warn').mockImplementation(() => {});
  const error = spyOn(providerLog, 'error').mockImplementation(() => {});
  try {
    await collect(provider('logs-untrusted', 'error').sendQuery('rate_limited', tmpdir()));
    expect(error.mock.calls).toEqual([[{ failureClass: 'rate_limited' }, 'provider.plugin.log']]);
    expect(warn.mock.calls).toEqual([]);
  } finally {
    warn.mockRestore();
    error.mockRestore();
  }
});

test('provider lifecycle events reach the host log as closed values', async () => {
  const warn = spyOn(providerLog, 'warn').mockImplementation(() => {});
  const error = spyOn(providerLog, 'error').mockImplementation(() => {});
  try {
    await collect(provider('logs-untrusted', 'warn').sendQuery('process_still_exiting', tmpdir()));
    await collect(provider('logs-untrusted', 'error').sendQuery('process_abnormal_exit', tmpdir()));
    expect(warn.mock.calls).toEqual([
      [{ lifecycle: 'process_still_exiting', waitedMs: 60_000 }, 'provider.plugin.log'],
    ]);
    expect(error.mock.calls).toEqual([
      [{ lifecycle: 'process_abnormal_exit', waitedMs: 60_000 }, 'provider.plugin.log'],
    ]);
    const logged = JSON.stringify([...warn.mock.calls, ...error.mock.calls]);
    expect(logged).not.toContain('credential-secret');
    expect(logged).not.toContain('provider.forged');
    expect(logged).not.toContain('forgedCount');
  } finally {
    warn.mockRestore();
    error.mockRestore();
  }
});

test('a credential input reaches the host log with only contract key names', async () => {
  const levels = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
  const spies = [providerLog, processLog].flatMap(logger =>
    levels.map(level => spyOn(logger, level).mockImplementation(() => {}))
  );
  const info = spies[levels.indexOf('info')];
  try {
    await collect(
      provider('logs-credential').sendQuery('turn', tmpdir(), undefined, {
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'delivered-secret' },
        userCredentialEnvKeys: ['CLAUDE_CODE_OAUTH_TOKEN'],
      })
    );
    expect(info.mock.calls).toEqual([
      [
        { credentialInput: 'delivered', credentialKeys: ['CLAUDE_CODE_OAUTH_TOKEN'] },
        'provider.plugin.log',
      ],
    ]);
    expect(JSON.stringify(spies.map(spy => spy.mock.calls))).not.toContain('delivered-secret');
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test('provider log records without a contract failure class or lifecycle event are dropped', async () => {
  const warn = spyOn(providerLog, 'warn').mockImplementation(() => {});
  try {
    await collect(provider('logs-untrusted', 'warn').sendQuery('credentialsecret', tmpdir()));
    await collect(provider('logs-untrusted', 'warn').sendQuery('', tmpdir()));
    expect(warn.mock.calls).toEqual([]);
  } finally {
    warn.mockRestore();
  }
});

test('container credential checks deliver only the execution credential bag to the provider', async () => {
  process.env.PROCESS_HOST_CANARY = 'host-value';
  try {
    expect(
      await provider('container-check').checkCredential({
        env: { TEST_CREDENTIAL: 'container-value', PATH: 'container-path' },
        execContext: { kind: 'container', containerId: 'runner' },
        cwd: '/runner',
        signal: AbortSignal.timeout(5000),
      })
    ).toEqual({ state: 'usable', source: 'native' });
  } finally {
    delete process.env.PROCESS_HOST_CANARY;
  }
});
