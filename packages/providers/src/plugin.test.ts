import { diagnoseBinary } from './shared/binary-diagnostics';
import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { registerSecret } from '@archon/paths/credential-redaction';
import { trackTempRoots } from '@archon/paths/test-utils';
import { type ProviderLog, connectProvider } from '@archon/provider-contract/plugin';
import { descriptor as claude } from './claude/descriptor';
import { descriptor as codex } from './codex/descriptor';
import { descriptor as pi } from './community/pi/descriptor';
import { descriptorRegistration } from './descriptor-registration';

const trackTempRoot = trackTempRoots();
const providers = [
  {
    descriptor: claude,
    path: 'claude',
    valid: { model: 'sonnet', settingSources: ['project'], claudeBinaryPath: '/binary' },
    invalid: [{ settingSources: ['bad'] }, { claudeBinaryPath: '' }],
  },
  {
    descriptor: codex,
    path: 'codex',
    valid: {
      model: 'gpt-5',
      modelReasoningEffort: 'high',
      webSearchMode: 'live',
      additionalDirectories: ['/repo'],
      codexBinaryPath: '/binary',
    },
    invalid: [
      { webSearchMode: 'bad' },
      { modelReasoningEffort: 'bad' },
      { additionalDirectories: [1] },
    ],
  },
  {
    descriptor: pi,
    path: 'community/pi',
    valid: {
      model: 'google/gemini',
      interactive: false,
      extensionFlags: { plan: true },
      nodes: { plan: { interactive: true } },
    },
    invalid: [
      { model: 'gemini' },
      { interactive: 'yes' },
      { nodes: { plan: { unknown: true } } },
      { extensionFlags: { plan: 1 } },
    ],
  },
];

function rejects(parse: () => unknown): boolean {
  try {
    parse();
    return false;
  } catch {
    return true;
  }
}

for (const { descriptor, path, valid, invalid } of providers) {
  test(`${descriptor.id} registration accepts valid config and rejects invalid config in every scope`, () => {
    const { parseConfig } = descriptorRegistration(descriptor, () => {
      throw new Error('not started');
    });
    for (const scope of ['install', 'run', 'snapshot'] as const) {
      expect(() => parseConfig(valid, scope)).not.toThrow();
      for (const fixture of [{ model: ' ' }, { model: 1 }, { unknown: true }, ...invalid]) {
        expect({ scope, fixture, rejected: rejects(() => parseConfig(fixture, scope)) }).toEqual({
          scope,
          fixture,
          rejected: true,
        });
      }
      if (scope === 'snapshot') {
        const snapshot = parseConfig(valid, scope);
        expect(snapshot).not.toHaveProperty(`${descriptor.id}BinaryPath`);
        expect(snapshot).not.toHaveProperty('settingSources');
        expect(snapshot).not.toHaveProperty('env');
        expect(snapshot).not.toHaveProperty('maxConcurrent');
      }
    }
  });

  test(`${descriptor.id} source plugin initializes and forwards filtered logs without corrupting RPC`, async () => {
    const home = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-provider-plugin-')));
    await mkdir(join(home, 'pi'), { recursive: true });
    const child = spawn(
      process.execPath,
      [
        '--no-env-file',
        '--preload',
        join(import.meta.dir, 'fixtures/plugin-logging-preload.ts'),
        join(import.meta.dir, path, 'plugin.ts'),
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          CODEX_HOME: join(home, 'codex'),
          PI_CODING_AGENT_DIR: join(home, 'pi'),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    const closed = new Promise<number | null>(resolve => child.once('close', resolve));
    const stderr = new Response(Readable.toWeb(child.stderr)).text();
    const logs: ProviderLog[] = [];
    let stdout = '';
    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
    });
    let client: Awaited<ReturnType<typeof connectProvider>> | undefined;
    try {
      client = await connectProvider(
        {
          readable: Readable.toWeb(child.stdout),
          writable: Writable.toWeb(child.stdin),
        },
        {
          onLog: record => {
            logs.push(record);
          },
        }
      );
      expect(client.descriptor).toEqual(descriptor);
      for (let call = 0; call < 2; call++) {
        expect(await client.diagnose({ signal: new AbortController().signal })).toEqual({
          checks: [{ id: 'fixture', label: 'Fixture', status: 'ok', message: 'Ready' }],
        });
      }
      expect(logs).toEqual(
        Array.from({ length: 2 }, () => ({
          level: 'error',
          msg: 'query_error',
          bindings: {
            module: `provider.${descriptor.id === 'pi' ? 'Pi' : descriptor.id === 'claude' ? 'Claude' : 'Codex'}Provider`,
            count: 2,
            resultReported: false,
            failureClass: 'auth',
          },
        }))
      );
      for (const secret of ['credential-secret', 'message-text', 'token-secret']) {
        expect(stdout).not.toContain(secret);
      }
      const manifest: unknown = JSON.parse(
        await readFile(
          resolve(import.meta.dir, `../../../plugins/provider-${descriptor.id}/archon-plugin.json`),
          'utf8'
        )
      );
      expect(manifest).toMatchObject({
        kind: 'provider',
        executable: `archon-provider-${descriptor.id}`,
      });
    } finally {
      if (client) await client.close();
      else child.kill();
      expect({ exit: await closed, stderr: await stderr }).toEqual({ exit: 0, stderr: '' });
    }
  });
}

test('the public providers barrel has no provider SDK in its bundle graph', async () => {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, 'index.ts')],
    target: 'bun',
    metafile: true,
  });
  expect(build.success).toBe(true);
  for (const file of Object.keys(build.metafile!.inputs)) {
    expect(file.replaceAll('\\', '/')).not.toMatch(
      /(?:@anthropic-ai\/claude-agent-sdk|@openai\/codex|@earendil-works\/pi-)/
    );
  }
});

test('binary diagnostics report resolution failures with redacted evidence and skip SDK-owned resolution', async () => {
  const previous = process.env.ARCHON_P4_SECRET;
  process.env.ARCHON_P4_SECRET = 'diagnostic-secret';
  try {
    const failure = await diagnoseBinary(
      'binary',
      'Provider binary',
      () => {
        throw new Error('resolver failed: diagnostic-secret');
      },
      new AbortController().signal
    );
    expect(failure.checks[0]).toMatchObject({
      status: 'fail',
      message: 'Provider binary could not resolve or spawn: resolver failed: [REDACTED]',
    });
    // Not in the env and not passed by the caller: only registration masks it.
    const token = 'registered-diagnostic-token-0123';
    registerSecret(token);
    const registered = await diagnoseBinary(
      'binary',
      'Provider binary',
      () => {
        throw new Error(`resolver failed: ${token}`);
      },
      new AbortController().signal
    );
    expect(registered.checks[0]?.message).toBe(
      'Provider binary could not resolve or spawn: resolver failed: [REDACTED]'
    );
    const absent = await diagnoseBinary(
      'binary',
      'Provider binary',
      async () => undefined,
      new AbortController().signal
    );
    expect(absent.checks[0].status).toBe('skip');
  } finally {
    if (previous === undefined) delete process.env.ARCHON_P4_SECRET;
    else process.env.ARCHON_P4_SECRET = previous;
  }
});
