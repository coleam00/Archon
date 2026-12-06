import { K } from '../store/keys';
import { invalidate, reload, set } from '../store/cache';
import { afterEach, beforeEach, describe, test, expect, spyOn } from 'bun:test';
import type { ProviderModelCatalog } from './providers';
import {
  buildAssistantUpdate,
  buildTiersUpdate,
  buildAliasesUpdate,
  seedAliasRows,
  type AssistantConfigForm,
  type SettingsScope,
  type TiersForm,
  type TierRowForm,
} from './settings';

function form(over: Partial<AssistantConfigForm> = {}): AssistantConfigForm {
  return {
    assistant: 'claude',
    models: {},
    modelReasoningEffort: '',
    webSearchMode: '',
    ...over,
  };
}

const seededCatalogKeys = ['codex', 'claude'].map(id => K.providerModelCatalog(id, 'install'));

beforeEach(() => {
  const catalog: ProviderModelCatalog = {
    status: 'ready',
    source: 'runtime',
    credentialScope: 'install',
    models: [{ id: 'retained-model', effortLevels: ['low'] }],
  };
  for (const key of seededCatalogKeys) set(key, catalog);
});

afterEach(() => {
  for (const key of seededCatalogKeys) invalidate(key, { discardData: true });
});

describe('buildAssistantUpdate', () => {
  test('omits an unselected default while saving provider model settings', async () => {
    expect(await buildAssistantUpdate(form({ assistant: '', models: { codex: 'gpt' } }))).toEqual({
      assistants: { codex: { model: 'gpt' } },
    });
  });

  test('passes the default assistant through', async () => {
    expect((await buildAssistantUpdate(form({ assistant: 'codex' }))).assistant).toBe('codex');
  });

  test('omits a provider whose model is blank (never writes {model: ""})', async () => {
    const body = await buildAssistantUpdate(form({ models: { claude: '', pi: '   ' } }));
    expect(body.assistants).toBeUndefined();
  });

  test('trims the model before writing it', async () => {
    const body = await buildAssistantUpdate(form({ models: { claude: '  sonnet  ' } }));
    expect(body.assistants).toEqual({ claude: { model: 'sonnet' } });
  });

  test('codex attaches reasoning effort + web search alongside its model', async () => {
    const body = await buildAssistantUpdate(
      form({
        assistant: 'codex',
        models: { codex: 'gpt-5.6-sol' },
        modelReasoningEffort: 'high',
        webSearchMode: 'live',
      })
    );
    expect(body.assistants).toEqual({
      codex: { model: 'gpt-5.6-sol', modelReasoningEffort: 'high', webSearchMode: 'live' },
    });
  });

  test('codex enums attach even when its model is blank (effort-only edit)', async () => {
    const body = await buildAssistantUpdate(
      form({ models: { codex: '' }, modelReasoningEffort: 'medium' })
    );
    expect(body.assistants).toEqual({ codex: { modelReasoningEffort: 'medium' } });
  });

  test('validates effort against the retained model when an empty model is omitted', async () => {
    await expect(
      buildAssistantUpdate(form({ models: { codex: '' }, modelReasoningEffort: 'high' }), {
        model: 'retained-model',
      })
    ).rejects.toThrow('Model retained-model does not support high');
  });

  test.each(['unavailable', 'not_connected'] as const)(
    'a %s model catalog prevents an explicit effort and permits clearing it',
    async status => {
      const result: ProviderModelCatalog =
        status === 'unavailable' ? { status, reason: 'query_failed' } : { status };
      set(K.providerModelCatalog('codex', 'install'), result);
      const draft = form({ models: { codex: 'typed-id' }, modelReasoningEffort: 'high' });
      await expect(buildAssistantUpdate(draft)).rejects.toThrow(
        'Could not verify reasoning levels'
      );
      expect(
        (
          await buildAssistantUpdate(
            { ...draft, modelReasoningEffort: '' },
            { modelReasoningEffort: 'high' }
          )
        ).assistants?.codex
      ).toEqual({ model: 'typed-id', modelReasoningEffort: null });
    }
  );

  test('reasoning/web-search are NOT attached to non-codex providers', async () => {
    const body = await buildAssistantUpdate(
      form({ models: { claude: 'opus' }, modelReasoningEffort: 'high', webSearchMode: 'live' })
    );
    expect(body.assistants).toEqual({ claude: { model: 'opus' } });
  });

  test('everything blank → just the assistant, no assistants key', async () => {
    const body = await buildAssistantUpdate(form({ models: { claude: '', codex: '' } }));
    expect(body).toEqual({ assistant: 'claude' });
  });
});

const BLANK: TierRowForm = { provider: '', model: '', effort: '' };
function tierForm(
  over: Partial<Record<'small' | 'medium' | 'large', Partial<TierRowForm>>>
): TiersForm {
  return {
    small: { ...BLANK, ...over.small },
    medium: { ...BLANK, ...over.medium },
    large: { ...BLANK, ...over.large },
  };
}

function buildModelRows(kind: 'tiers' | 'aliases', scope: SettingsScope) {
  const rows = [
    { name: '@first', provider: 'first-provider', model: 'first-model', effort: 'high' },
    { name: '@second', provider: 'second-provider', model: 'second-model', effort: 'high' },
    { name: '@third', provider: 'second-provider', model: 'third-model', effort: 'high' },
  ] as const;
  return kind === 'tiers'
    ? buildTiersUpdate(tierForm({ small: rows[0], medium: rows[1], large: rows[2] }), scope)
    : buildAliasesUpdate([...rows], [], scope);
}

function stubCatalogFetch(respond: () => Promise<Response>) {
  const fetchStub = Object.assign(respond, { preconnect: fetch.preconnect });
  return spyOn(globalThis, 'fetch').mockImplementation(fetchStub);
}

test.each([
  ['tiers', 'install'],
  ['aliases', 'user'],
] as const)(
  '%s gathers cold %s catalogs once per provider and checks every model from each response',
  async (kind, scope) => {
    const first = K.providerModelCatalog('first-provider', scope);
    const second = K.providerModelCatalog('second-provider', scope);
    invalidate(first, { discardData: true });
    invalidate(second, { discardData: true });
    const opened = Promise.withResolvers<void>();
    const catalog: ProviderModelCatalog = {
      status: 'ready',
      source: 'runtime',
      credentialScope: scope,
      models: [{ id: 'third-model', effortLevels: ['low'] }],
    };
    const fetchCatalog = stubCatalogFetch(async () => {
      await opened.promise;
      return Response.json(catalog);
    });
    try {
      const saving = buildModelRows(kind, scope);
      const started = fetchCatalog.mock.calls.map(([url]) => url);
      opened.resolve();
      await expect(saving).rejects.toThrow('Model third-model does not support high');
      expect(started).toEqual([
        `/api/providers/first-provider/model-catalog?scope=${scope}`,
        `/api/providers/second-provider/model-catalog?scope=${scope}`,
      ]);
      set(second, { ...catalog, models: [{ id: 'third-model', effortLevels: ['high'] }] });
      const result = await buildModelRows(kind, scope);
      const rows = 'tiers' in result ? result.tiers : result.aliases;
      expect(Object.values(rows)).toHaveLength(3);
      expect(fetchCatalog).toHaveBeenCalledTimes(2);
    } finally {
      opened.resolve();
      fetchCatalog.mockRestore();
      invalidate(first, { discardData: true });
      invalidate(second, { discardData: true });
    }
  }
);

test.each([
  ['tiers', 'install', 'changed'],
  ['aliases', 'user', 'discarded'],
  ['tiers', 'user', 'refreshing'],
  ['aliases', 'install', 'failed'],
  ['aliases', 'user', 'unavailable'],
] as const)(
  '%s rechecks the %s catalog that was %s while waiting for another provider',
  async (kind, scope, change) => {
    const first = K.providerModelCatalog('first-provider', scope);
    const second = K.providerModelCatalog('second-provider', scope);
    const ready: ProviderModelCatalog = {
      status: 'ready',
      source: 'runtime',
      credentialScope: scope,
      models: [{ id: 'first-model', effortLevels: ['high'] }],
    };
    set(first, ready);
    invalidate(second, { discardData: true });
    const started = Promise.withResolvers<void>();
    const cold = Promise.withResolvers<Response>();
    const refresh = Promise.withResolvers<ProviderModelCatalog>();
    const fetchCatalog = stubCatalogFetch(() => {
      started.resolve();
      return cold.promise;
    });
    try {
      const saving = buildModelRows(kind, scope);
      await started.promise;
      let expectedError = 'Could not verify reasoning levels';
      if (change === 'changed') {
        set(first, { ...ready, models: [{ id: 'first-model', effortLevels: ['low'] }] });
        expectedError = 'does not support high';
      } else if (change === 'discarded') {
        invalidate(first, { discardData: true });
      } else if (change === 'refreshing') {
        void reload(first, () => refresh.promise);
      } else if (change === 'failed') {
        await reload(first, () => Promise.reject(new Error('catalog refresh failed')));
        expectedError = 'catalog refresh failed';
      } else {
        set(first, {
          status: 'unavailable',
          reason: 'query_failed',
        } satisfies ProviderModelCatalog);
      }
      cold.resolve(Response.json(ready));
      await expect(saving).rejects.toThrow(expectedError);
      expect(fetchCatalog).toHaveBeenCalledTimes(1);
      expect(fetchCatalog.mock.calls[0]?.[0]).toBe(
        `/api/providers/second-provider/model-catalog?scope=${scope}`
      );
    } finally {
      refresh.resolve(ready);
      fetchCatalog.mockRestore();
      invalidate(first, { discardData: true });
      invalidate(second, { discardData: true });
    }
  }
);

describe('buildTiersUpdate', () => {
  test('omits effort when blank', async () => {
    const body = await buildTiersUpdate(
      tierForm({ large: { provider: 'claude', model: 'opus' } }),
      'install'
    );
    expect(body.tiers.large).toEqual({ provider: 'claude', model: 'opus' });
  });

  test('blank provider → null (unset)', async () => {
    const body = await buildTiersUpdate(
      tierForm({ large: { provider: '', model: 'opus' } }),
      'install'
    );
    expect(body.tiers.large).toBeNull();
  });

  test('a selected provider requires a model ID', async () => {
    await expect(
      buildTiersUpdate(tierForm({ large: { provider: 'claude', model: '  ' } }), 'install')
    ).rejects.toThrow('Enter a model ID for the large tier, or choose Default.');
  });

  test('a blank row unsets its tier only when the tier was loaded', async () => {
    expect(await buildTiersUpdate(tierForm({}), 'user', ['large'])).toEqual({
      tiers: { large: null },
    });
  });

  test('always sends all three tiers (set + null)', async () => {
    const body = await buildTiersUpdate(
      tierForm({ small: { provider: 'claude', model: 'haiku' } }),
      'install'
    );
    expect(body.tiers.small).toEqual({ provider: 'claude', model: 'haiku' });
    expect(body.tiers.medium).toBeNull();
    expect(body.tiers.large).toBeNull();
  });

  test('trims whitespace on every field', async () => {
    const body = await buildTiersUpdate(
      tierForm({ large: { provider: '  claude ', model: ' opus ', effort: 'high' } }),
      'install'
    );
    expect(body.tiers.large).toEqual({ provider: 'claude', model: 'opus', effort: 'high' });
  });
});

describe('buildAliasesUpdate / seedAliasRows', () => {
  test('complete rows become entries, effort optional', async () => {
    const body = await buildAliasesUpdate(
      [
        { name: '@fast', provider: 'claude', model: 'haiku', effort: '' },
        { name: '@deep', provider: 'codex', model: 'gpt-5.5', effort: 'high' },
      ],
      [],
      'install'
    );
    expect(body.aliases['@fast']).toEqual({ provider: 'claude', model: 'haiku' });
    expect(body.aliases['@deep']).toEqual({ provider: 'codex', model: 'gpt-5.5', effort: 'high' });
  });

  test('baseline names missing from the rows are sent as null (delete)', async () => {
    const body = await buildAliasesUpdate([], ['@fast'], 'install');
    expect(body.aliases['@fast']).toBeNull();
  });

  test('rename = old name null + new name set', async () => {
    const body = await buildAliasesUpdate(
      [{ name: '@quick', provider: 'claude', model: 'haiku', effort: '' }],
      ['@fast'],
      'install'
    );
    expect(body.aliases['@fast']).toBeNull();
    expect(body.aliases['@quick']).toEqual({ provider: 'claude', model: 'haiku' });
  });

  test.each(['name', 'provider', 'model'] as const)(
    'rejects an alias row with a blank %s',
    async field => {
      await expect(
        buildAliasesUpdate(
          [{ name: '@quick', provider: 'claude', model: 'haiku', effort: '', [field]: ' ' }],
          ['@fast'],
          'install'
        )
      ).rejects.toThrow('Enter a name, provider, and model ID for alias row 1.');
    }
  );

  test('a complete row without the @ prefix is rejected with the server message', async () => {
    await expect(
      buildAliasesUpdate(
        [{ name: 'fast', provider: 'claude', model: 'haiku', effort: '' }],
        [],
        'install'
      )
    ).rejects.toThrow("Alias name 'fast' must start with '@' (e.g. '@fast').");
  });

  test('seedAliasRows sorts by name and fills effort with empty string', () => {
    const rows = seedAliasRows({
      '@z': { provider: 'codex', model: 'gpt-5.5' },
      '@a': { provider: 'claude', model: 'haiku', effort: 'low' },
    });
    expect(rows.map(r => r.name)).toEqual(['@a', '@z']);
    expect(rows[0]).toEqual({ name: '@a', provider: 'claude', model: 'haiku', effort: 'low' });
    expect(rows[1]?.effort).toBe('');
  });
});
