/**
 * Real-SDK integration test for the per-call `models.json` that carries a custom
 * provider's `${VAR}` substitutions into Pi's session auth.
 *
 * Archon writes a per-call `models.json` with `${VAR}` references substituted
 * against the request env and passes it as `modelsPath` to `ModelRuntime.create`,
 * so the SDK reads literal values from disk and never falls through to `process.env`.
 * Protected references become a placeholder no env can resolve, so a host shell
 * token cannot reach the file or the resolved key.
 *
 * The file runs against the real `@earendil-works/pi-coding-agent` SDK. It has its
 * own test group in package.json, so no other file's `mock.module` of the SDK can
 * reach it.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ModelRuntime } from '@earendil-works/pi-coding-agent';

import { trackTempRoots } from '@archon/paths/test-utils';

import {
  buildCustomProviderModelsPath,
  createRequestModelRuntime,
  getUserModelsStorePath,
} from './request-auth';

// Every test points tmpdir() at a root it owns, so the per-call files written
// under tmpdir()/archon-pi-models (and the fixture dirs below) are removed with
// that root instead of piling up in the real tmpdir.
// node:os tmpdir() reads TMPDIR on POSIX and TMP/TEMP on Windows.
const trackTempRoot = trackTempRoots();
const SAVED_ENV_KEYS = ['TMPDIR', 'TMP', 'TEMP', 'PI_CODING_AGENT_DIR', 'GH_TOKEN'] as const;
let scratchTmp = '';
let originalEnv: (string | undefined)[] = [];

function makeUserModelsDir(providers: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'archon-pi-int-user-'));
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers }));
  process.env.PI_CODING_AGENT_DIR = dir;
  return dir;
}

describe('buildCustomProviderModelsPath integration with the real pi-coding-agent SDK', () => {
  beforeEach(() => {
    scratchTmp = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-pi-int-tmp-')));
    originalEnv = SAVED_ENV_KEYS.map(key => process.env[key]);
    for (const key of ['TMPDIR', 'TMP', 'TEMP'] as const) process.env[key] = scratchTmp;
    delete process.env.GH_TOKEN;
    // Keep the user's actual ~/.pi/agent/models.json out of the SDK's default lookup.
    process.env.PI_CODING_AGENT_DIR = '/nonexistent-for-archon-int-tests';
  });

  afterEach(() => {
    SAVED_ENV_KEYS.forEach((key, i) => {
      const value = originalEnv[i];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  });

  test('a per-call models.json with substituted ${VAR} resolves the credential end-to-end', async () => {
    // Define a credentialless custom provider in the user models.json. The
    // apiKey uses a `${MYGW_API_KEY}` template; the headers reference a
    // separate `${MYGW_PROJECT}`. Neither key is in `process.env` (Archon
    // deliberately keeps per-call secrets off process.env).
    makeUserModelsDir({
      mygw: {
        baseUrl: 'https://gateway.example/v1',
        api: 'openai-completions',
        apiKey: 'prefix-${MYGW_API_KEY}',
        headers: { 'X-Project': '${MYGW_PROJECT}' },
        models: [{ id: 'demo' }],
      },
    });

    const perCallPath = buildCustomProviderModelsPath({
      provider: 'mygw',
      env: { MYGW_API_KEY: 'request-secret', MYGW_PROJECT: 'project-123' },
      protectedEnvKeys: [],
    });
    expect(perCallPath).toBeDefined();

    // Now point the SDK at the per-call file. The runtime reads the literal
    // substituted values directly (no `${VAR}` substitution at runtime,
    // because the values are no longer templates) and resolves the auth.
    const runtime = await ModelRuntime.create({
      modelsPath: perCallPath,
      authPath: undefined,
      refreshOnCreate: false,
    });
    const model = runtime.getModel('mygw', 'demo');
    expect(model).toBeDefined();
    const resolution = await runtime.getAuth(model!);
    // Resolution returns the literal substituted apiKey and headers.
    expect(resolution?.auth.apiKey).toBe('prefix-request-secret');
    // `configuredHeaders` carries the literal 'project-123' (not a
    // template, no fallback to process.env).
    const configuredHeaders = runtime.getCompatibilityRequestConfig(model!).headers;
    expect(configuredHeaders).toEqual({ 'X-Project': 'project-123' });
  });

  // Pi parses the per-call file again, so every literal Archon writes must read back as
  // itself through Pi's own resolver.
  test.each([
    ['a key containing $', '${MYGW_API_KEY}', { MYGW_API_KEY: 'k3y$Secret' }, 'k3y$Secret'],
    ['a key containing $$', '${MYGW_API_KEY}', { MYGW_API_KEY: 'a$$b' }, 'a$$b'],
    ['an escaped $ beside a reference', 'p$$-${MYGW_API_KEY}', { MYGW_API_KEY: 'k' }, 'p$-k'],
    [
      'a key starting with !',
      '${MYGW_API_KEY}',
      { MYGW_API_KEY: '!not-a-command' },
      '!not-a-command',
    ],
  ])(
    '%s reads back through Pi as the value Archon resolved',
    async (_label, apiKey, env, expected) => {
      makeUserModelsDir({
        mygw: {
          baseUrl: 'https://gateway.example/v1',
          api: 'openai-completions',
          apiKey,
          models: [{ id: 'demo' }],
        },
      });
      const perCallPath = buildCustomProviderModelsPath({
        provider: 'mygw',
        env,
        protectedEnvKeys: [],
      });
      const runtime = await ModelRuntime.create({
        modelsPath: perCallPath,
        authPath: undefined,
        refreshOnCreate: false,
      });
      const model = runtime.getModel('mygw', 'demo');
      const resolution = await runtime.getAuth(model!);
      expect(resolution?.auth.apiKey).toBe(expected);
    }
  );

  test('a protected ${VAR} becomes a placeholder no env resolves, even with the var set in the host shell', async () => {
    // Round-2 regression: a CI runner with GH_TOKEN set in the host shell
    // leaked the shell's GitHub PAT into the per-call file via Pi's
    // `process.env` fallback. With the placeholder substitution, even if
    // the host shell GH_TOKEN is `host-shell-leak-test`, the SDK cannot
    // resolve the placeholder name and throws.
    process.env.GH_TOKEN = 'host-shell-leak-test';
    makeUserModelsDir({
      mygw: {
        baseUrl: 'https://gateway.example/v1',
        api: 'openai-completions',
        apiKey: 'Bearer ${GH_TOKEN}',
        models: [{ id: 'demo' }],
      },
    });

    const perCallPath = buildCustomProviderModelsPath({
      provider: 'mygw',
      env: { GH_TOKEN: 'acting-user-secret' },
      protectedEnvKeys: ['GH_TOKEN'],
    });
    expect(perCallPath).toBeDefined();
    const written = JSON.parse(readFileSync(perCallPath as string, 'utf-8') as string) as {
      providers: { mygw: { apiKey: string } };
    };
    // No leak: the host shell value is never written to the file.
    expect(written.providers.mygw.apiKey).toBe('Bearer ${__ARCHON_BLOCKED_GH_TOKEN__}');
    expect(written.providers.mygw.apiKey).not.toContain('host-shell-leak-test');
    expect(written.providers.mygw.apiKey).not.toContain('acting-user-secret');

    // SDK fails on the placeholder even though host shell GH_TOKEN is set.
    const runtime = await ModelRuntime.create({
      modelsPath: perCallPath,
      refreshOnCreate: false,
    });
    const model = runtime.getModel('mygw', 'demo');
    expect(model).toBeDefined();
    await expect(runtime.getAuth(model!)).rejects.toThrow(/__ARCHON_BLOCKED_GH_TOKEN__/);
  });

  test('the per-call models.json outlives a provider registration until release()', async () => {
    // Pi re-reads modelsPath on refresh() and treats a missing file as an
    // empty config; registerProvider() ends with a background refresh(). The
    // custom provider must survive that for the whole session.
    makeUserModelsDir({
      mygw: {
        baseUrl: 'https://gateway.example/v1',
        api: 'openai-completions',
        apiKey: '${MYGW_API_KEY}',
        models: [{ id: 'demo' }],
      },
    });
    const { runtime, release } = await createRequestModelRuntime(
      options => ModelRuntime.create(options),
      undefined,
      { provider: 'mygw', env: { MYGW_API_KEY: 'request-secret' }, protectedEnvKeys: [] }
    );

    runtime.registerProvider('other', {
      baseUrl: 'https://other.example/v1',
      api: 'openai-completions',
      apiKey: 'other-key',
      models: [
        {
          id: 'o1',
          name: 'o1',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 1000,
          maxTokens: 100,
        },
      ],
    });
    // Runs the same ModelConfig.load(modelsPath) as the background refresh
    // registerProvider() started, and settles after it.
    await runtime.refresh({ allowNetwork: false });

    const model = runtime.getModel('mygw', 'demo');
    expect(model).toBeDefined();
    expect((await runtime.getAuth(model!))?.auth.apiKey).toBe('request-secret');

    // Only the per-call file lives in the per-call directory, and release()
    // removes it.
    const perCallDir = join(scratchTmp, 'archon-pi-models');
    expect(readdirSync(perCallDir)).toHaveLength(1);
    release();
    expect(readdirSync(perCallDir)).toEqual([]);
  });

  test("the per-call runtime reads the user's models-store.json, not one beside the per-call file", async () => {
    // Pi derives the catalog store from dirname(modelsPath) unless told
    // otherwise; a model the user's Pi learned into models-store.json must
    // still resolve when the runtime reads a per-call models.json.
    const userDir = makeUserModelsDir({
      mygw: {
        baseUrl: 'https://gateway.example/v1',
        api: 'openai-completions',
        apiKey: '${MYGW_API_KEY}',
        models: [{ id: 'demo' }],
      },
    });
    expect(getUserModelsStorePath()).toBe(join(userDir, 'models-store.json'));
    writeFileSync(
      getUserModelsStorePath(),
      JSON.stringify({
        openrouter: {
          models: [
            {
              id: 'archon-test/store-only-model',
              name: 'Archon store-only test model',
              api: 'openai-completions',
              baseUrl: 'https://openrouter.ai/api/v1',
              provider: 'openrouter',
              reasoning: false,
              input: ['text'],
              cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 131072,
              maxTokens: 32768,
            },
          ],
          checkedAt: Date.now(),
          lastModified: Date.now(),
        },
      })
    );
    const { runtime, release } = await createRequestModelRuntime(
      options => ModelRuntime.create(options),
      undefined,
      { provider: 'mygw', env: { MYGW_API_KEY: 'request-secret' }, protectedEnvKeys: [] }
    );
    try {
      expect(runtime.getModel('openrouter', 'archon-test/store-only-model')).toBeDefined();
    } finally {
      release();
    }
  });

  // Windows has no POSIX mode bits — stat reports 0o666/0o444 from the
  // read-only attribute regardless of the mode passed to writeFileSync — so
  // the assertion is meaningless there and the test is skipped.
  test.skipIf(process.platform === 'win32')(
    'per-call file is written with owner-only mode (0o600) and the directory with 0o700',
    () => {
      // Round-2 review: the file was written world-readable (mode 0o644) on a
      // default-umask Linux host, leaking the substituted secret to every
      // local account. The fix sets explicit mode AND chmod after to defeat
      // umask.
      makeUserModelsDir({
        mygw: {
          baseUrl: 'https://gateway.example/v1',
          api: 'openai-completions',
          apiKey: 'prefix-${MYGW_API_KEY}',
          models: [{ id: 'demo' }],
        },
      });

      const perCallPath = buildCustomProviderModelsPath({
        provider: 'mygw',
        env: { MYGW_API_KEY: 'request-secret' },
        protectedEnvKeys: [],
      });
      expect(perCallPath).toBeDefined();
      const fileStat = statSync(perCallPath as string);
      // Permission bits only — `mode & 0o777` strips the file-type bits.
      expect(fileStat.mode & 0o777).toBe(0o600);
      const dirStat = statSync(join(perCallPath as string, '..'));
      expect(dirStat.mode & 0o777).toBe(0o700);
    }
  );
});
