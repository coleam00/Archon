import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { checkCredentialStatuses } from '@archon/provider-contract/conformance';
import { resolvePiAuth } from './auth';
import { PiProvider } from './provider';
import * as sdkSetup from './sdk-setup';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { ModelsError } from '@earendil-works/pi-ai';
import * as bunOAuth from '@earendil-works/pi-ai/bun-oauth';

const trackTempRoot = trackTempRoots();
const secret = 'planted-pi-credential';
const keys = [
  'PI_CODING_AGENT_DIR',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_OAUTH_TOKEN',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'XAI_API_KEY',
  'PI_FIXTURE_TOKEN',
  'PI_HOST_ONLY_KEY',
  'PI_CONFIG_ONLY_KEY',
  'PI_A',
  'PI_B',
] as const;
let previous: Record<string, string | undefined>;
let root: string;

beforeEach(() => {
  previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  root = trackTempRoot(mkdtempSync(join(tmpdir(), 'pi-credential-check-')));
  process.env.PI_CODING_AGENT_DIR = root;
  writeFileSync(join(root, 'auth.json'), '{}');
  writeFileSync(
    join(root, 'models.json'),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: 'http://localhost:1234/v1',
          api: 'openai-completions',
          models: [{ id: 'model', name: 'Local' }],
        },
      },
    })
  );
});
afterEach(() => {
  for (const key of keys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
});
/**
 * Makes openai's auth check throw. That fails Pi's whole availability pass, which leaves
 * its snapshot of stored providers empty.
 */
const failUnrelatedProviderCheck = (): ReturnType<typeof spyOn<typeof ModelRuntime, 'create'>> => {
  const realCreate = ModelRuntime.create.bind(ModelRuntime);
  return spyOn(ModelRuntime, 'create').mockImplementation(async options => {
    const runtime = await realCreate({ ...options, refreshOnCreate: false });
    const models = Reflect.get(runtime, 'models') as Pick<ModelRuntime, 'checkAuth'>;
    const checkAuth = models.checkAuth.bind(models);
    models.checkAuth = async (providerId, checkOptions) =>
      providerId === 'openai'
        ? Promise.reject(new Error('unrelated check failed'))
        : checkAuth(providerId, checkOptions);
    await runtime.refresh();
    return runtime;
  });
};
const check = (model = 'anthropic/claude-sonnet-4-6', env: Record<string, string> = {}) =>
  new PiProvider().checkCredential({ model, env, signal: new AbortController().signal });

describe('Pi native credentials', () => {
  test('API keys resolve through the native runtime without surfacing the key', async () => {
    writeFileSync(
      join(root, 'auth.json'),
      JSON.stringify({ anthropic: { type: 'api_key', key: secret } })
    );
    expect(
      await checkCredentialStatuses([{ name: 'Pi API key', expected: 'usable', secret, check }])
    ).toEqual([]);
  });
  test('uses the native Pi default model when Archon has none', async () => {
    writeFileSync(
      join(root, 'settings.json'),
      JSON.stringify({ defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-6' })
    );
    writeFileSync(
      join(root, 'auth.json'),
      JSON.stringify({ anthropic: { type: 'api_key', key: secret } })
    );
    expect(
      await new PiProvider().checkCredential({ env: {}, signal: new AbortController().signal })
    ).toEqual({ state: 'usable', source: 'native' });
  });
  test.each([
    ['anthropic', 'anthropic/claude-sonnet-4-6'],
    ['xai', 'xai/grok-4.3'],
  ])(
    'a login check for %s finishes OAuth registration before reading a stored grant',
    async (provider, model) => {
      sdkSetup.resetOAuthFlowRegistrationForTest();
      writeFileSync(
        join(root, 'auth.json'),
        JSON.stringify({
          [provider]: {
            type: 'oauth',
            access: secret,
            refresh: 'refresh-token',
            expires: Date.now() + 3_600_000,
          },
        })
      );
      // ensurePiOAuthFlowsRegistered swallows a failed registration, and source
      // mode can still load the flow without it, so a usable status alone does
      // not prove registration worked. Watch the bundled loaders get registered.
      const realRegisterFlows = bunOAuth.registerBunOAuthFlows;
      const registerFlows = spyOn(bunOAuth, 'registerBunOAuthFlows').mockImplementation(() =>
        realRegisterFlows()
      );
      // Hold the registration promise open. create() is the first read of the
      // stored grant, so it must not start until that promise settles.
      let releaseRegistration = (): void => {};
      const gate = new Promise<void>(resolve => {
        releaseRegistration = resolve;
      });
      let registrationStarted = (): void => {};
      const started = new Promise<void>(resolve => {
        registrationStarted = resolve;
      });
      let registration: Promise<void> | undefined;
      const realRegister = sdkSetup.ensurePiOAuthFlowsRegistered;
      const register = spyOn(sdkSetup, 'ensurePiOAuthFlowsRegistered').mockImplementation(() => {
        registration = realRegister();
        registrationStarted();
        return registration.then(() => gate);
      });
      // Record whether the gate was open at each create() call, so the ordering
      // check holds however fast registration settles.
      let released = false;
      const createdAfterRelease: boolean[] = [];
      const realCreate = ModelRuntime.create.bind(ModelRuntime);
      const create = spyOn(ModelRuntime, 'create').mockImplementation(options => {
        createdAfterRelease.push(released);
        return realCreate(options);
      });
      const status = check(model);
      try {
        await Promise.race([
          started,
          status.then(result => {
            throw new Error(`check settled before OAuth registration: ${JSON.stringify(result)}`);
          }),
        ]);
        await registration;
        expect(registerFlows.mock.results).toEqual([{ type: 'return', value: undefined }]);
        released = true;
        releaseRegistration();
        expect(await status).toEqual({ state: 'usable', source: 'native' });
        expect(register).toHaveBeenCalledTimes(1);
        expect(create).toHaveBeenCalled();
        expect(createdAfterRelease).not.toContain(false);
      } finally {
        // Let the check finish before the spies come off, so it never runs
        // against the real create() or a reset registration cache. The drain
        // swallows its own error so it cannot mask a failed assertion above.
        releaseRegistration();
        await status.catch(() => undefined);
        create.mockRestore();
        register.mockRestore();
        registerFlows.mockRestore();
        sdkSetup.resetOAuthFlowRegistrationForTest();
      }
    }
  );
  test('a request env key overrides a stored OAuth grant', async () => {
    writeFileSync(
      join(root, 'auth.json'),
      JSON.stringify({
        anthropic: { type: 'oauth', access: secret, refresh: 'dead-refresh', expires: 1 },
      })
    );
    expect(await check(undefined, { ANTHROPIC_API_KEY: secret })).toEqual({
      state: 'usable',
      source: 'native',
    });
  });
  test('uses assistant config model and key; an empty request value does not hide it', async () => {
    const request = {
      assistantConfig: { model: 'anthropic/claude-sonnet-4-6', env: { ANTHROPIC_API_KEY: secret } },
      env: {},
      signal: new AbortController().signal,
    };
    expect(await new PiProvider().checkCredential(request)).toEqual({
      state: 'usable',
      source: 'native',
    });
    expect(
      await new PiProvider().checkCredential({ ...request, env: { ANTHROPIC_API_KEY: '' } })
    ).toEqual({ state: 'usable', source: 'native' });
  });
  test('an expired OAuth grant reports a failed native refresh', async () => {
    writeFileSync(
      join(root, 'auth.json'),
      JSON.stringify({
        anthropic: { type: 'oauth', access: secret, refresh: 'dead-refresh', expires: 1 },
      })
    );
    const runtime = await ModelRuntime.create();
    const oauth = runtime.getProvider('anthropic')?.auth.oauth;
    if (!oauth) throw new Error('Anthropic OAuth runtime missing');
    const refresh = spyOn(oauth, 'refresh').mockRejectedValue(
      new ModelsError('oauth', 'refresh fixture failed')
    );
    const create = spyOn(ModelRuntime, 'create').mockResolvedValue(runtime);
    try {
      expect(
        await checkCredentialStatuses([
          { name: 'Pi OAuth', expected: 'check_failed', secret, check },
        ])
      ).toEqual([]);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      create.mockRestore();
      refresh.mockRestore();
    }
  });
  test('reads the per-run auth file a turn reads', async () => {
    const authPath = join(root, 'delivered-auth.json');
    writeFileSync(authPath, JSON.stringify({ anthropic: { type: 'api_key', key: secret } }));
    expect(await check(undefined, { ARCHON_PI_AUTH_PATH: authPath })).toEqual({
      state: 'usable',
      source: 'native',
    });
  });
  test('keeps the native login for a provider the per-run auth file does not cover (#4273)', async () => {
    // A connected OpenAI key was delivered for another node; this node runs on the
    // user's own `pi /login` for Anthropic.
    writeFileSync(
      join(root, 'auth.json'),
      JSON.stringify({ anthropic: { type: 'api_key', key: secret } })
    );
    const authPath = join(root, 'delivered-auth.json');
    writeFileSync(authPath, JSON.stringify({ openai: { type: 'api_key', key: 'delivered-key' } }));
    expect(await check(undefined, { ARCHON_PI_AUTH_PATH: authPath })).toEqual({
      state: 'usable',
      source: 'native',
    });
    // Preflight checks without the per-run path; it reaches the same answer.
    expect(await check()).toEqual({ state: 'usable', source: 'native' });
  });
  test('a delivered credential wins over the native login for the provider it covers', async () => {
    // The native grant is expired with a dead refresh token: reading it would fail.
    writeFileSync(
      join(root, 'auth.json'),
      JSON.stringify({
        anthropic: { type: 'oauth', access: 'native', refresh: 'dead-refresh', expires: 1 },
      })
    );
    const authPath = join(root, 'delivered-auth.json');
    writeFileSync(authPath, JSON.stringify({ anthropic: { type: 'api_key', key: secret } }));
    expect(await check(undefined, { ARCHON_PI_AUTH_PATH: authPath })).toEqual({
      state: 'usable',
      source: 'native',
    });
  });
  test('substitutes a custom provider key from the request env the way a turn does', async () => {
    writeFileSync(
      join(root, 'models.json'),
      JSON.stringify({
        providers: {
          local: {
            baseUrl: 'http://localhost:1234/v1',
            api: 'openai-completions',
            apiKey: '${PI_CHECK_LOCAL_KEY}',
            models: [{ id: 'model', name: 'Local' }],
          },
        },
      })
    );
    expect(await check('local/model', { PI_CHECK_LOCAL_KEY: secret })).toEqual({
      state: 'usable',
      source: 'native',
    });
  });
  test('resolves a custom provider key set only in assistant config env, as a turn does', async () => {
    writeFileSync(
      join(root, 'models.json'),
      JSON.stringify({
        providers: {
          local: {
            baseUrl: 'http://localhost:1234/v1',
            api: 'openai-completions',
            apiKey: '${PI_CONFIG_ONLY_KEY}',
            models: [{ id: 'model', name: 'Local' }],
          },
        },
      })
    );
    expect(
      await new PiProvider().checkCredential({
        assistantConfig: { model: 'local/model', env: { PI_CONFIG_ONLY_KEY: secret } },
        env: {},
        signal: new AbortController().signal,
      })
    ).toEqual({ state: 'usable', source: 'native' });
  });
  describe('a runtime error that echoes a configured credential', () => {
    const leakingRefresh = async () => {
      writeFileSync(
        join(root, 'auth.json'),
        JSON.stringify({
          anthropic: { type: 'oauth', access: 'stale', refresh: 'dead-refresh', expires: 1 },
        })
      );
      const runtime = await ModelRuntime.create();
      const oauth = runtime.getProvider('anthropic')?.auth.oauth;
      if (!oauth) throw new Error('Anthropic OAuth runtime missing');
      const refresh = spyOn(oauth, 'refresh').mockRejectedValue(
        new ModelsError('auth', `refresh rejected for ${secret}`)
      );
      const create = spyOn(ModelRuntime, 'create').mockResolvedValue(runtime);
      return (): void => {
        create.mockRestore();
        refresh.mockRestore();
      };
    };
    const fixtureEnv = { PI_FIXTURE_TOKEN: secret };

    test('is redacted from the check, with the value in the request env', async () => {
      const restore = await leakingRefresh();
      try {
        expect(await check(undefined, fixtureEnv)).toEqual({
          state: 'check_failed',
          source: 'native',
          evidence: 'OAuth refresh failed for anthropic: refresh rejected for [REDACTED]',
        });
      } finally {
        restore();
      }
    });
    test('is redacted from the check, with the value in assistant config env', async () => {
      const restore = await leakingRefresh();
      try {
        expect(
          await new PiProvider().checkCredential({
            assistantConfig: { model: 'anthropic/claude-sonnet-4-6', env: fixtureEnv },
            env: {},
            signal: new AbortController().signal,
          })
        ).toEqual({
          state: 'check_failed',
          source: 'native',
          evidence: 'OAuth refresh failed for anthropic: refresh rejected for [REDACTED]',
        });
      } finally {
        restore();
      }
    });
    test('is redacted from the check, with the value only in process.env as a turn reads it', async () => {
      const restore = await leakingRefresh();
      process.env.PI_FIXTURE_TOKEN = secret;
      try {
        expect(await check(undefined, {})).toEqual({
          state: 'check_failed',
          source: 'native',
          evidence: 'OAuth refresh failed for anthropic: refresh rejected for [REDACTED]',
        });
      } finally {
        restore();
      }
    });
    test('is redacted from the check when the runtime cannot be created', async () => {
      const create = spyOn(ModelRuntime, 'create').mockRejectedValue(
        new Error(`models config rejected ${secret}`)
      );
      try {
        expect(await check(undefined, fixtureEnv)).toEqual({
          state: 'check_failed',
          source: 'native',
          evidence: 'models config rejected [REDACTED]',
        });
      } finally {
        create.mockRestore();
      }
    });
    test('is redacted from the failed turn', async () => {
      const restore = await leakingRefresh();
      try {
        const chunks = [];
        for await (const chunk of new PiProvider().sendQuery('test', root, undefined, {
          model: 'anthropic/claude-sonnet-4-6',
          env: fixtureEnv,
        }))
          chunks.push(chunk);
        const result = JSON.stringify(chunks.find(chunk => chunk.type === 'result'));
        expect(result).toContain('refresh rejected for [REDACTED]');
        expect(result).not.toContain(secret);
      } finally {
        restore();
      }
    });
  });
  test('mapped missing auth is not_connected; a local provider is not_checked', async () => {
    expect(await check()).toEqual({ state: 'not_connected', source: 'native' });
    expect(await check('local/model')).toEqual({ state: 'not_checked', source: 'native' });
  });
  test('a delivered Anthropic subscription token is not a Pi credential', async () => {
    expect(await check(undefined, { ANTHROPIC_OAUTH_TOKEN: secret })).toEqual({
      state: 'not_connected',
      source: 'native',
    });
  });
  test('a model outside the static catalog is not_checked, as a turn defers it to extensions', async () => {
    expect(await check('anthropic/extension-model')).toEqual({
      state: 'not_checked',
      source: 'native',
    });
  });
  test('send reports auth only for the mapped missing credential', async () => {
    const chunks = [];
    for await (const chunk of new PiProvider().sendQuery('test', root, undefined, {
      model: 'anthropic/claude-sonnet-4-6',
    }))
      chunks.push(chunk);
    const result = chunks.find(chunk => chunk.type === 'result');
    expect(result).toMatchObject({ failure: { class: 'auth' } });
  });
  test('the native check executes a configured key command', async () => {
    const marker = join(root, 'command-ran');
    writeFileSync(
      join(root, 'auth.json'),
      JSON.stringify({
        anthropic: { type: 'api_key', key: `!printf ran > '${marker}'; printf '${secret}'` },
      })
    );
    expect(await check()).toEqual({ state: 'usable', source: 'native' });
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, 'utf8')).toBe('ran');
  });
  test('a failing auth.json key command is unusable on the check and the turn', async () => {
    writeFileSync(
      join(root, 'auth.json'),
      JSON.stringify({ anthropic: { type: 'api_key', key: '!exit 1' } })
    );
    expect(await check()).toMatchObject({
      state: 'unusable',
      source: 'native',
      evidence: expect.stringContaining('auth.json'),
    });
    const chunks = [];
    for await (const chunk of new PiProvider().sendQuery('test', root, undefined, {
      model: 'anthropic/claude-sonnet-4-6',
    }))
      chunks.push(chunk);
    expect(chunks.find(chunk => chunk.type === 'result')).toMatchObject({
      failure: { class: 'auth' },
      errors: [expect.stringContaining('auth.json')],
    });
  });
  test('a failing auth.json key command is unusable when another provider check throws', async () => {
    writeFileSync(
      join(root, 'auth.json'),
      JSON.stringify({ anthropic: { type: 'api_key', key: '!exit 1' } })
    );
    const create = failUnrelatedProviderCheck();
    try {
      expect(await check()).toMatchObject({
        state: 'unusable',
        source: 'native',
        evidence: expect.stringContaining('auth.json'),
      });
    } finally {
      create.mockRestore();
    }
  });
  test('a failing models.json key command fails the check and the turn alike', async () => {
    const marker = join(root, 'command-ran');
    writeFileSync(
      join(root, 'models.json'),
      JSON.stringify({ providers: { anthropic: { apiKey: `!printf ran > '${marker}'; exit 1` } } })
    );
    expect(await check()).toMatchObject({ state: 'unusable', source: 'native' });
    expect(readFileSync(marker, 'utf8')).toBe('ran');
    const chunks = [];
    for await (const chunk of new PiProvider().sendQuery('test', root, undefined, {
      model: 'anthropic/claude-sonnet-4-6',
    }))
      chunks.push(chunk);
    expect(chunks.find(chunk => chunk.type === 'result')).toMatchObject({
      failure: { class: 'auth' },
    });
  });
  describe('a turn against a local server', () => {
    let server: ReturnType<typeof Bun.serve>;
    let authorizations: (string | null)[];
    let pin: ReturnType<typeof spyOn<ModelRuntime, 'setRuntimeApiKey'>>;
    beforeEach(() => {
      authorizations = [];
      server = Bun.serve({
        port: 0,
        fetch(request) {
          authorizations.push(request.headers.get('authorization'));
          return Response.json({ error: { message: 'fixture rejection' } }, { status: 401 });
        },
      });
      pin = spyOn(ModelRuntime.prototype, 'setRuntimeApiKey');
      // Each retry resolves the key again; one attempt keeps the counts about the node.
      writeFileSync(join(root, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
    });
    afterEach(async () => {
      pin.mockRestore();
      await server.stop(true);
    });
    const localProvider = (apiKey?: string): void => {
      writeFileSync(
        join(root, 'models.json'),
        JSON.stringify({
          providers: {
            local: {
              baseUrl: `http://127.0.0.1:${server.port}/v1`,
              api: 'openai-completions',
              ...(apiKey ? { apiKey } : {}),
              models: [{ id: 'model', name: 'Local' }],
            },
          },
        })
      );
    };
    const runTurn = async (): Promise<void> => {
      for await (const _chunk of new PiProvider().sendQuery('test', root, undefined, {
        model: 'local/model',
      }));
    };

    test('a node runs a models.json key command once, and doctor runs it once', async () => {
      const runs = join(root, 'runs');
      const runCount = (): number =>
        existsSync(runs) ? readFileSync(runs, 'utf8').trim().split('\n').length : 0;
      localProvider(`!printf 'run\\n' >> '${runs}'; printf '${secret}'`);

      expect(await check('local/model')).toEqual({ state: 'usable', source: 'native' });
      expect(runCount()).toBe(1);

      await runTurn();
      // The request carried the key the command printed, and the command ran once more.
      expect(authorizations.length).toBeGreaterThan(0);
      expect(new Set(authorizations)).toEqual(new Set([`Bearer ${secret}`]));
      expect(runCount()).toBe(2);
      expect(pin).toHaveBeenCalledTimes(1);
    });
    test("the pin gate reads Pi's credential store with the turn's abort signal", async () => {
      localProvider(`!printf '${secret}'`);
      const controller = new AbortController();
      const list = spyOn(ModelRuntime.prototype, 'listCredentials');
      try {
        for await (const _chunk of new PiProvider().sendQuery('test', root, undefined, {
          model: 'local/model',
          abortSignal: controller.signal,
        }));
        expect(pin).toHaveBeenCalledTimes(1);
        expect(list).toHaveBeenCalledWith({ signal: controller.signal });
      } finally {
        list.mockRestore();
      }
    });
    test('a turn substitutes a host env reference into a per-call file it removes', async () => {
      process.env.PI_HOST_ONLY_KEY = secret;
      localProvider('${PI_HOST_ONLY_KEY}');
      const realCreate = ModelRuntime.create.bind(ModelRuntime);
      let modelsPath: string | undefined;
      const create = spyOn(ModelRuntime, 'create').mockImplementation(options => {
        modelsPath = options?.modelsPath ?? undefined;
        return realCreate(options);
      });
      try {
        await runTurn();
      } finally {
        create.mockRestore();
      }
      expect(modelsPath).toBeString();
      expect(existsSync(modelsPath ?? '')).toBe(false);
      expect(new Set(authorizations)).toEqual(new Set([`Bearer ${secret}`]));
    });
    test('the check and a turn resolve a models.json ${VAR} alike from every env source', async () => {
      // One variable takes every request, assistant config and host assignment: absent,
      // empty, or a value naming its source, so the key a turn sends shows which one won.
      // Each variable resolves on its own, so two variables only need to show the key joins
      // them: each comes from one source, or none.
      const sources = ['request', 'config', 'host'] as const;
      type Envs = Record<(typeof sources)[number], Record<string, string>>;
      const singleVariable = Array.from({ length: 3 ** sources.length }, (_, combo) => {
        const env: Envs = { request: {}, config: {}, host: {} };
        sources.forEach((source, slot) => {
          const choice = Math.floor(combo / 3 ** slot) % 3;
          if (choice === 1) env[source].PI_A = '';
          if (choice === 2) env[source].PI_A = `PI_A-${source}`;
        });
        return env;
      });
      const twoVariables = [undefined, ...sources].flatMap(a =>
        [undefined, ...sources].map(b => {
          const env: Envs = { request: {}, config: {}, host: {} };
          if (a) env[a].PI_A = `PI_A-${a}`;
          if (b) env[b].PI_B = `PI_B-${b}`;
          return env;
        })
      );
      // The check reports only a state; the key it resolved is the last getAuth result.
      const getAuth = spyOn(ModelRuntime.prototype, 'getAuth');
      const mismatches: string[] = [];
      let cases = 0;
      try {
        for (const [vars, envs] of [
          [['PI_A'], singleVariable],
          [['PI_A', 'PI_B'], twoVariables],
        ] as const) {
          localProvider(vars.map(name => `\${${name}}`).join('-'));
          for (const env of envs) {
            const setHost = (): void => {
              for (const name of vars) delete process.env[name];
              Object.assign(process.env, env.host);
            };
            cases++;

            setHost();
            getAuth.mockClear();
            const status = await new PiProvider().checkCredential({
              model: 'local/model',
              assistantConfig: { env: env.config },
              env: env.request,
              signal: new AbortController().signal,
            });
            const resolution = getAuth.mock.results.at(-1)?.value as ReturnType<
              ModelRuntime['getAuth']
            >;
            const checked =
              status.state === 'usable' ? `Bearer ${(await resolution)?.auth.apiKey}` : 'none';

            setHost();
            authorizations.length = 0;
            for await (const _chunk of new PiProvider().sendQuery('test', root, undefined, {
              model: 'local/model',
              assistantConfig: { env: env.config },
              env: env.request,
            }));
            const sent = [...new Set(authorizations)].join(', ') || 'none';

            if (checked !== sent) {
              mismatches.push(`${JSON.stringify(env)}: check ${checked}, turn ${sent}`);
            }
          }
        }
      } finally {
        getAuth.mockRestore();
      }
      expect(cases).toBe(27 + 16);
      expect(mismatches).toEqual([]);
    });
    test('a stored auth.json key is not pinned when another provider check throws', async () => {
      localProvider(`!printf '${secret}-from-command'`);
      writeFileSync(
        join(root, 'auth.json'),
        JSON.stringify({ local: { type: 'api_key', key: secret } })
      );
      const create = failUnrelatedProviderCheck();
      try {
        await runTurn();
      } finally {
        create.mockRestore();
      }
      expect(new Set(authorizations)).toEqual(new Set([`Bearer ${secret}`]));
      expect(pin).not.toHaveBeenCalled();
    });
    test('a stored auth.json key is not pinned, so Pi keeps resolving it', async () => {
      localProvider();
      writeFileSync(
        join(root, 'auth.json'),
        JSON.stringify({ local: { type: 'api_key', key: secret } })
      );
      await runTurn();
      expect(new Set(authorizations)).toEqual(new Set([`Bearer ${secret}`]));
      expect(pin).not.toHaveBeenCalled();
    });
  });
  test('a model only in the persisted catalog is checked as a turn checks it', async () => {
    // Pi's refresh restores the persisted pi.dev catalog, where models newer than the
    // bundled catalog live. A runtime built without it would defer this model to extensions.
    writeFileSync(
      join(root, 'models-store.json'),
      JSON.stringify({
        anthropic: {
          lastModified: Number.MAX_SAFE_INTEGER,
          models: [
            {
              id: 'claude-persisted-only',
              name: 'Persisted only',
              api: 'anthropic-messages',
              provider: 'anthropic',
              baseUrl: 'https://api.anthropic.com',
              reasoning: false,
              input: ['text'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 200000,
              maxTokens: 8192,
            },
          ],
        },
      })
    );
    expect(await check('anthropic/claude-persisted-only')).toEqual({
      state: 'not_connected',
      source: 'native',
    });
    const chunks = [];
    for await (const chunk of new PiProvider().sendQuery('test', root, undefined, {
      model: 'anthropic/claude-persisted-only',
    }))
      chunks.push(chunk);
    expect(chunks.find(chunk => chunk.type === 'result')).toMatchObject({
      failure: { class: 'auth' },
    });
  });
  test('typed auth rejection is unusable regardless of its prose', async () => {
    const runtime = await ModelRuntime.create();
    const auth = spyOn(runtime, 'checkAuth').mockRejectedValue(
      new ModelsError('auth', 'fixture rejection')
    );
    try {
      expect(await resolvePiAuth(runtime, 'anthropic', [])).toEqual({
        status: { state: 'unusable', source: 'native', evidence: 'fixture rejection' },
      });
    } finally {
      auth.mockRestore();
    }
  });
  test('a check cancelled while the key command runs is check_failed', async () => {
    const controller = new AbortController();
    const runtime: Parameters<typeof resolvePiAuth>[0] = {
      listCredentials: async () => [],
      checkAuth: async () => ({ type: 'api_key', source: 'configured API key' }),
      getAuth: async () => {
        controller.abort(new Error('cancelled'));
        return { auth: { apiKey: secret }, source: 'configured API key' };
      },
    };
    expect(await resolvePiAuth(runtime, 'anthropic', [], controller.signal)).toEqual({
      status: { state: 'check_failed', source: 'native', evidence: 'cancelled' },
    });
  });
  test('aborted checks are check_failed', async () => {
    expect(
      await new PiProvider().checkCredential({
        model: 'anthropic/model',
        env: {},
        signal: AbortSignal.abort(new Error('cancelled')),
      })
    ).toEqual({ state: 'check_failed', source: 'native', evidence: 'cancelled' });
  });
});
