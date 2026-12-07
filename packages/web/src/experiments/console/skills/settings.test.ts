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
      expectedCodex: { model: null, modelReasoningEffort: null },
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

  test.each([{}, { modelReasoningEffort: 'low' }])(
    'requires an explicit model when changing inherited Codex reasoning (saved %j)',
    async previousCodex => {
      await expect(
        buildAssistantUpdate(form({ models: { codex: '  ' }, modelReasoningEffort: 'high' }), {
          assistants: { codex: previousCodex },
        })
      ).rejects.toThrow(/explicit model ID/i);
    }
  );

  test('validates an explicit model that rewrites a padded saved Codex ID', async () => {
    const previous = { model: ' retained-model ', modelReasoningEffort: 'high' };
    await expect(
      buildAssistantUpdate(
        form({ models: { codex: 'retained-model' }, modelReasoningEffort: 'high' }),
        { assistants: { codex: previous } }
      )
    ).rejects.toThrow('Model retained-model does not support high');
  });

  test.each([' ', ' retained-model '])(
    'preserves a padded Codex ID when the model field is %j',
    async input => {
      const previous = { model: ' retained-model ', modelReasoningEffort: 'high' };
      const update = await buildAssistantUpdate(
        form({
          models: { codex: input, pi: 'old/pi' },
          modelReasoningEffort: 'high',
          webSearchMode: 'live',
        }),
        { assistant: 'claude', assistants: { codex: previous, pi: { model: 'old/pi' } } }
      );
      expect(update).toEqual({ assistants: { codex: { webSearchMode: 'live' } } });
    }
  );

  test('an effort-only edit sends the exact stored model and effort as its precondition', async () => {
    const previous = { model: ' retained-model ', modelReasoningEffort: 'high' };
    const body = await buildAssistantUpdate(
      form({ models: { codex: '' }, modelReasoningEffort: 'low' }),
      { assistant: 'claude', assistants: { codex: previous } }
    );
    expect(body).toEqual({
      assistants: { codex: { modelReasoningEffort: 'low' } },
      expectedCodex: previous,
    });
  });

  test('validates a changed effort against the retained model when an empty model is omitted', async () => {
    await expect(
      buildAssistantUpdate(form({ models: { codex: '' }, modelReasoningEffort: 'high' }), {
        assistants: { codex: { model: ' retained-model ', modelReasoningEffort: 'low' } },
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
            { assistants: { codex: { modelReasoningEffort: 'high' } } }
          )
        ).assistants?.codex
      ).toEqual({ model: 'typed-id', modelReasoningEffort: null });
    }
  );

  test('non-Pi model IDs keep whitespace around a slash when matching catalog efforts', async () => {
    set(K.providerModelCatalog('codex', 'install'), {
      status: 'ready',
      source: 'runtime',
      credentialScope: 'install',
      models: [{ id: 'custom/plain', effortLevels: [] }],
    } satisfies ProviderModelCatalog);
    const model = 'custom / plain';
    const body = await buildAssistantUpdate(
      form({ models: { codex: model }, modelReasoningEffort: 'high' })
    );
    expect(body.assistants?.codex).toEqual({ model, modelReasoningEffort: 'high' });
  });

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
    ? buildTiersUpdate(tierForm({ small: rows[0], medium: rows[1], large: rows[2] }), scope, {})
    : buildAliasesUpdate([...rows], {}, scope);
}

function stubCatalogFetch(respond: () => Promise<Response>) {
  const fetchStub = Object.assign(respond, { preconnect: fetch.preconnect });
  return spyOn(globalThis, 'fetch').mockImplementation(fetchStub);
}

const savedCodex = { provider: 'codex', model: 'retained-model', effort: 'high' } as const;
const newClaude = { provider: 'claude', model: 'new-manual', effort: '' } as const;

test('unrelated edits leave legacy whitespace-only tier and alias fields untouched', async () => {
  const oldTier = { ...savedCodex, provider: ' ' };
  const oldAlias = { ...savedCodex, model: ' ' };
  await expect(
    buildTiersUpdate(tierForm({ small: { ...oldTier, model: 'new' } }), 'install', {
      small: oldTier,
    })
  ).rejects.toThrow('Choose a provider');
  expect(
    await buildTiersUpdate(tierForm({ small: oldTier, large: newClaude }), 'install', {
      small: oldTier,
    })
  ).toEqual({ tiers: { large: { provider: 'claude', model: 'new-manual' } } });
  expect(
    await buildAliasesUpdate(
      [
        { name: '@old', ...oldAlias },
        { name: '@new', ...newClaude },
      ],
      { '@old': oldAlias },
      'install'
    )
  ).toEqual({ aliases: { '@new': { provider: 'claude', model: 'new-manual' } } });
});

test.each([
  {
    edit: 'switching the default assistant',
    save: () =>
      buildAssistantUpdate(
        form({
          assistant: 'claude',
          models: { codex: savedCodex.model },
          modelReasoningEffort: savedCodex.effort,
        }),
        {
          assistant: 'codex',
          assistants: {
            codex: { model: savedCodex.model, modelReasoningEffort: savedCodex.effort },
          },
        }
      ),
    expected: { assistant: 'claude' },
  },
  {
    edit: 'changing web search while retaining a historical effort without a model',
    save: () =>
      buildAssistantUpdate(
        form({ webSearchMode: 'live', models: { codex: '' }, modelReasoningEffort: 'high' }),
        { assistant: 'claude', assistants: { codex: { modelReasoningEffort: 'high' } } }
      ),
    expected: { assistants: { codex: { webSearchMode: 'live' } } },
  },
  {
    edit: 'adding a tier on another provider',
    save: () =>
      buildTiersUpdate(
        tierForm({ small: { ...savedCodex, model: ' retained-model ' }, large: newClaude }),
        'install',
        {
          small: savedCodex,
        }
      ),
    expected: { tiers: { large: { provider: 'claude', model: 'new-manual' } } },
  },
  {
    edit: 'adding an alias on another provider',
    save: () =>
      buildAliasesUpdate(
        [
          { name: '@saved', ...savedCodex },
          { name: '@new', ...newClaude },
        ],
        { '@saved': savedCodex },
        'install'
      ),
    expected: { aliases: { '@new': { provider: 'claude', model: 'new-manual' } } },
  },
])(
  '$edit does not query the unchanged Codex binding during an outage',
  async ({ save, expected }) => {
    invalidate(K.providerModelCatalog('codex', 'install'), { discardData: true });
    const fetchCatalog = stubCatalogFetch(async () =>
      Response.json({ status: 'unavailable', reason: 'timeout' })
    );
    try {
      expect(await save()).toEqual(expected);
      expect(fetchCatalog).not.toHaveBeenCalled();
    } finally {
      fetchCatalog.mockRestore();
    }
  }
);

test.each(['tiers', 'aliases'] as const)(
  '%s leaves an untouched padded provider alone and uses its registered ID when editing the model',
  async kind => {
    const saved = { ...savedCodex, provider: ' codex ', model: 'original-model' };
    const save = (model: string, effort: 'high' | '') => {
      const row = { ...saved, model, effort };
      return kind === 'tiers'
        ? buildTiersUpdate(tierForm({ small: row }), 'install', { small: saved })
        : buildAliasesUpdate([{ name: '@saved', ...row }], { '@saved': saved }, 'install');
    };
    invalidate(K.providerModelCatalog('codex', 'install'), { discardData: true });
    const fetchCatalog = stubCatalogFetch(async () =>
      Response.json({
        status: 'ready',
        source: 'runtime',
        credentialScope: 'install',
        models: [{ id: 'low-only', effortLevels: ['low'] }],
      } satisfies ProviderModelCatalog)
    );
    try {
      expect(await save(saved.model, 'high')).toEqual(
        kind === 'tiers' ? { tiers: {} } : { aliases: {} }
      );
      expect(fetchCatalog).not.toHaveBeenCalled();
      await expect(save('low-only', 'high')).rejects.toThrow(
        'Model low-only does not support high'
      );
      expect(fetchCatalog.mock.calls.map(([url]) => url)).toEqual([
        '/api/providers/codex/model-catalog?scope=install',
      ]);
      const canonical = { provider: 'codex', model: 'low-only' };
      expect(await save('low-only', '')).toEqual(
        kind === 'tiers' ? { tiers: { small: canonical } } : { aliases: { '@saved': canonical } }
      );
    } finally {
      fetchCatalog.mockRestore();
      invalidate(K.providerModelCatalog(saved.provider, 'install'), { discardData: true });
    }
  }
);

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
      'install',
      {}
    );
    expect(body.tiers.large).toEqual({ provider: 'claude', model: 'opus' });
  });

  test('Default unsets only a previously configured tier', async () => {
    const body = await buildTiersUpdate(
      tierForm({ large: { provider: '', model: 'opus' } }),
      'install',
      { large: { provider: 'claude', model: 'opus' } }
    );
    expect(body.tiers).toEqual({ large: null });
  });

  test('an untouched padded tier stays out of an unrelated PATCH', async () => {
    const padded = { ...savedCodex, model: ' retained-model ' };
    const body = await buildTiersUpdate(tierForm({ small: padded, large: newClaude }), 'install', {
      small: padded,
    });
    expect(body.tiers).toEqual({ large: { provider: 'claude', model: 'new-manual' } });
  });

  test.each([
    { provider: 'claude', model: 'retained-model', effort: 'high' },
    { provider: 'codex', model: 'RETAINED-MODEL', effort: 'high' },
    { provider: ' codex ', model: 'retained-model', effort: 'high' },
    { provider: 'codex', model: ' retained-model ', effort: 'high' },
    { provider: 'codex', model: 'retained-model', effort: 'low' },
  ] as const)(
    'changing any part of a saved selection validates the new effort (baseline %j)',
    async baseline => {
      await expect(
        buildTiersUpdate(tierForm({ small: savedCodex }), 'install', { small: baseline })
      ).rejects.toThrow('does not support high');
    }
  );

  test('a selected provider requires a model ID', async () => {
    await expect(
      buildTiersUpdate(tierForm({ large: { provider: 'claude', model: '  ' } }), 'install', {})
    ).rejects.toThrow('Enter a model ID for the large tier, or choose Default.');
  });

  test('a blank row unsets its tier only when the tier was loaded', async () => {
    expect(await buildTiersUpdate(tierForm({}), 'user', { large: savedCodex })).toEqual({
      tiers: { large: null },
    });
  });

  test('sends only the newly configured tier on an empty baseline', async () => {
    const body = await buildTiersUpdate(
      tierForm({ small: { provider: 'claude', model: 'haiku' } }),
      'install',
      {}
    );
    expect(body.tiers).toEqual({ small: { provider: 'claude', model: 'haiku' } });
  });

  test('trims whitespace on every field', async () => {
    const body = await buildTiersUpdate(
      tierForm({ large: { provider: '  claude ', model: ' opus ', effort: 'high' } }),
      'install',
      {}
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
      {},
      'install'
    );
    expect(body.aliases['@fast']).toEqual({ provider: 'claude', model: 'haiku' });
    expect(body.aliases['@deep']).toEqual({ provider: 'codex', model: 'gpt-5.5', effort: 'high' });
  });

  test('a padded alias model stays untouched until explicitly rewritten', async () => {
    const baseline = { '@saved': { ...savedCodex, model: ' retained-model ' } };
    expect(await buildAliasesUpdate(seedAliasRows(baseline), baseline, 'install')).toEqual({
      aliases: {},
    });
    const edited = { name: '@saved', ...savedCodex };
    await expect(buildAliasesUpdate([edited], baseline, 'install')).rejects.toThrow(
      'Model retained-model does not support high'
    );
    const body = await buildAliasesUpdate([{ ...edited, effort: 'low' }], baseline, 'install');
    expect(body.aliases).toEqual({ '@saved': { ...savedCodex, effort: 'low' } });
  });

  test('adding an alias preserves an untouched saved name with a trailing space', async () => {
    const baseline = { '@saved ': savedCodex };
    const rows = [...seedAliasRows(baseline), { name: '@new', ...newClaude }];
    const body = await buildAliasesUpdate(rows, baseline, 'install');
    expect(body.aliases).toEqual({ '@new': { provider: 'claude', model: 'new-manual' } });
  });

  test('a new alias does not inherit the validation exemption of another name', async () => {
    await expect(
      buildAliasesUpdate([{ name: '@new', ...savedCodex }], { '@old': savedCodex }, 'install')
    ).rejects.toThrow('does not support high');
  });

  test('validates the final binding of duplicate trimmed alias names', async () => {
    const body = await buildAliasesUpdate(
      [
        { name: '@same', ...savedCodex },
        { name: ' @same ', ...newClaude },
      ],
      {},
      'install'
    );
    expect(body.aliases).toEqual({ '@same': { provider: 'claude', model: 'new-manual' } });
  });

  test('baseline names missing from the rows are sent as null (delete)', async () => {
    const body = await buildAliasesUpdate(
      [],
      { '@fast': { provider: 'claude', model: 'haiku' } },
      'install'
    );
    expect(body.aliases['@fast']).toBeNull();
  });

  test('rename = old name null + new name set', async () => {
    const body = await buildAliasesUpdate(
      [{ name: '@quick', provider: 'claude', model: 'haiku', effort: '' }],
      { '@fast': { provider: 'claude', model: 'haiku' } },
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
          { '@fast': { provider: 'claude', model: 'haiku' } },
          'install'
        )
      ).rejects.toThrow('Enter a name, provider, and model ID for alias row 1.');
    }
  );

  test('a complete row without the @ prefix is rejected with the server message', async () => {
    await expect(
      buildAliasesUpdate(
        [{ name: 'fast', provider: 'claude', model: 'haiku', effort: '' }],
        {},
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
