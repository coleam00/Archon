// @archon-test-isolated
import { mock, describe, test, expect, beforeEach } from 'bun:test';
import { createMockQuery, createQueryResult, mockPostgresDialect } from '../test/mocks/database';

const mockQuery = createMockQuery();
const mockLogError = mock(() => {});

mock.module('./connection', () => ({
  pool: { query: mockQuery },
  getDialect: () => mockPostgresDialect,
}));

mock.module('@archon/paths', () => ({
  createLogger: mock(() => ({
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mockLogError,
    debug: mock(() => {}),
    trace: mock(() => {}),
    fatal: mock(() => {}),
  })),
}));

import { registerBuiltinProviders } from '@archon/providers/in-process';
import { UserAiPrefsError } from '@archon/workflows/base-ai-profile';
import {
  getUserAiPrefs,
  getUserAiPrefsWithProblems,
  requireUserAiPrefs,
  setUserTiers,
  setUserAliases,
  setUserDefault,
  clearUserAiPrefs,
} from './user-ai-prefs-store';

const USER = 'user-1';

function prefsRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 'row-1',
    user_id: USER,
    tiers: null,
    aliases: null,
    default_provider: null,
    default_model: null,
    created_at: '2026-06-11T00:00:00Z',
    updated_at: '2026-06-11T00:00:00Z',
    ...overrides,
  };
}

registerBuiltinProviders();

describe('user-ai-prefs-store', () => {
  beforeEach(() => {
    mockQuery.mockClear();
    mockLogError.mockClear();
  });

  describe('getUserAiPrefs', () => {
    test('returns {} when no row exists', async () => {
      const result = await getUserAiPrefs(USER);
      expect(result).toEqual({});
      expect(mockQuery.mock.calls[0][1]).toEqual([USER]);
    });

    test('parses JSON columns, default_provider, and default_model', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          prefsRow({
            tiers: JSON.stringify({ large: { provider: 'claude', model: 'opus' } }),
            aliases: JSON.stringify({ '@fast': { provider: 'codex', model: 'gpt-5.6-sol' } }),
            default_provider: 'codex',
            default_model: 'gpt-5.5',
          }),
        ])
      );
      const result = await getUserAiPrefs(USER);
      expect(result).toEqual({
        tiers: { large: { provider: 'claude', model: 'opus' } },
        aliases: { '@fast': { provider: 'codex', model: 'gpt-5.6-sol' } },
        defaultProvider: 'codex',
        defaultModel: 'gpt-5.5',
      });
    });

    test('omits fields that are NULL', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          prefsRow({ tiers: JSON.stringify({ small: { provider: 'claude', model: 'haiku' } }) }),
        ])
      );
      const result = await getUserAiPrefs(USER);
      expect(result.tiers).toEqual({ small: { provider: 'claude', model: 'haiku' } });
      expect(result.aliases).toBeUndefined();
      expect(result.defaultProvider).toBeUndefined();
      expect(result.defaultModel).toBeUndefined();
    });

    test('treats a corrupt JSON column as unset', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([prefsRow({ tiers: '{not json' })]));
      const result = await getUserAiPrefs(USER);
      expect(result.tiers).toBeUndefined();
    });

    test.each(['tiers', 'aliases'] as const)(
      'treats retired thinking in stored %s as unset without discarding other preferences',
      async column => {
        const otherColumn = column === 'tiers' ? 'aliases' : 'tiers';
        const invalid =
          column === 'tiers'
            ? { medium: { provider: 'claude', model: 'sonnet', thinking: 'adaptive' } }
            : { '@deep': { provider: 'claude', model: 'opus', thinking: 'adaptive' } };
        const valid =
          otherColumn === 'tiers'
            ? { small: { provider: 'claude', model: 'haiku' } }
            : { '@fast': { provider: 'codex', model: 'gpt-5.6-sol' } };
        mockQuery.mockResolvedValueOnce(
          createQueryResult([
            prefsRow({
              [column]: JSON.stringify(invalid),
              [otherColumn]: JSON.stringify(valid),
              default_provider: 'codex',
              default_model: 'gpt-5.5',
            }),
          ])
        );

        const result = await getUserAiPrefs(USER);

        expect(result[column]).toBeUndefined();
        expect(result[otherColumn]).toEqual(valid);
        expect(result.defaultProvider).toBe('codex');
        expect(result.defaultModel).toBe('gpt-5.5');
        const [{ err, column: loggedColumn }, event] = mockLogError.mock.calls.at(
          -1
        ) as unknown as [{ err: Error; column: string }, string];
        expect(event).toBe('db.user_ai_prefs_validation_failed');
        expect(loggedColumn).toBe(column);
        expect(err.message).toMatch(/thinking.*effort:/);
      }
    );
  });

  describe('requireUserAiPrefs', () => {
    test.each([
      ['tiers that are not JSON', 'tiers', '{secret-model'],
      ['a tier without a model', 'tiers', JSON.stringify({ large: { provider: 'secret-model' } })],
      [
        'an alias without its prefix',
        'aliases',
        JSON.stringify({ 'secret-model': { provider: 'claude', model: 'opus' } }),
      ],
      ['an empty tiers column', 'tiers', ''],
      ['an empty aliases column', 'aliases', ''],
    ])(
      'refuses %s; settings still open, and no stored value is shown or logged',
      async (_case, column, raw) => {
        mockQuery.mockResolvedValueOnce(createQueryResult([prefsRow({ [column]: raw })]));
        const error = await requireUserAiPrefs(USER).catch((e: unknown) => e);
        if (!(error instanceof UserAiPrefsError)) throw new Error('expected a refusal');
        expect(error.problem).toContain(column);

        mockQuery.mockResolvedValueOnce(createQueryResult([prefsRow({ [column]: raw })]));
        expect(await getUserAiPrefs(USER)).toEqual({});
        expect(mockLogError).toHaveBeenCalled();
        const shown = Bun.inspect([error, mockLogError.mock.calls], { depth: 10 });
        expect(shown).not.toContain('secret-model');
      }
    );

    test('an alias name that breaks the rule is refused with the rule, not the name', async () => {
      const row = prefsRow({
        aliases: JSON.stringify({ '@': { provider: 'claude', model: 'opus' } }),
      });
      mockQuery.mockResolvedValueOnce(createQueryResult([row]));
      const error = await requireUserAiPrefs(USER).catch((e: unknown) => e);
      if (!(error instanceof UserAiPrefsError)) throw new Error('expected a refusal');
      expect(error.problem).toBe(
        "Your stored AI preferences are not valid: aliases. An alias name is '@' followed by a name, not a tier name, and each alias names a provider and a model."
      );
    });
  });

  test.each([
    ['an empty provider', { default_provider: '' }],
    ['a provider that is not installed', { default_provider: 'secret-provider' }],
    ['an empty model', { default_provider: 'claude', default_model: '' }],
    ['a model without a provider', { default_model: 'secret-model' }],
  ])(
    'a stored default with %s is unusable without naming it; settings still open',
    async (_case, row) => {
      mockQuery.mockResolvedValueOnce(createQueryResult([prefsRow(row)]));
      const { defaultProvider, unusableDefault } = await requireUserAiPrefs(USER);
      expect(defaultProvider).toBeUndefined();
      expect(unusableDefault?.fix).toContain('archon ai default');
      expect(Bun.inspect(unusableDefault)).not.toContain('secret');
      mockQuery.mockResolvedValueOnce(createQueryResult([prefsRow(row)]));
      await expect(getUserAiPrefs(USER)).resolves.toBeDefined();
    }
  );

  test('an entry whose provider is not installed is unusable by name, and other writes keep it', async () => {
    const opus = { provider: 'claude', model: 'opus' };
    const retired = { provider: 'secret-provider', model: 'secret-model' };
    const row = prefsRow({
      tiers: JSON.stringify({ large: retired }),
      aliases: JSON.stringify({ '@fine': opus, '@retired': retired }),
    });
    mockQuery.mockResolvedValueOnce(createQueryResult([row]));
    const { unusable } = await requireUserAiPrefs(USER);
    expect(Object.keys(unusable ?? {}).sort()).toEqual(['@retired', 'large']);
    expect(unusable?.['@retired']?.fix).toContain('archon ai alias set @retired');
    expect(unusable?.large?.fix).toContain('archon ai tier set large');
    expect(Bun.inspect(unusable, { depth: 10 })).not.toContain('secret');

    mockQuery.mockResolvedValueOnce(createQueryResult([row]));
    expect(await setUserAliases(USER, { '@new': opus })).toBeUndefined();
    const [, params] = mockQuery.mock.lastCall as unknown as [string, unknown[]];
    expect(JSON.parse(params[2] as string)).toEqual({
      '@fine': opus,
      '@retired': retired,
      '@new': opus,
    });

    // The fix the refusal names: set the entry again by name.
    mockQuery.mockResolvedValueOnce(createQueryResult([row]));
    await setUserAliases(USER, { '@retired': opus });
    const [, repaired] = mockQuery.mock.lastCall as unknown as [string, unknown[]];
    expect(JSON.parse(repaired[2] as string)).toEqual({ '@fine': opus, '@retired': opus });
  });

  test('settings list every problem at once, in the words a run is refused with', async () => {
    const retired = { provider: 'secret-provider', model: 'secret-model' };
    const broken = {
      tiers: JSON.stringify({ small: {}, large: retired }),
      aliases: JSON.stringify({ '@retired': retired }),
      default_provider: 'secret-provider',
    };
    mockQuery.mockResolvedValueOnce(createQueryResult([prefsRow(broken)]));
    const { problems } = await getUserAiPrefsWithProblems(USER);
    mockQuery.mockResolvedValueOnce(createQueryResult([prefsRow(broken)]));
    const refusal = await requireUserAiPrefs(USER).catch((e: unknown) => e);
    // Without the invalid tier the rest is refused one lookup at a time.
    const row = prefsRow({ ...broken, tiers: JSON.stringify({ large: retired }) });
    mockQuery.mockResolvedValueOnce(createQueryResult([row]));
    const { unusable, unusableDefault } = await requireUserAiPrefs(USER);

    if (!(refusal instanceof UserAiPrefsError)) throw new Error('expected a refusal');
    if (!unusableDefault || !unusable?.large || !unusable['@retired'])
      throw new Error('expected each to be unusable');
    expect(problems).toEqual([
      { part: 'tiers', problem: refusal.problem },
      { part: 'default', problem: unusableDefault.problem },
      { part: 'tiers', name: 'large', problem: unusable.large.problem },
      { part: 'aliases', name: '@retired', problem: unusable['@retired'].problem },
    ]);
    expect(JSON.stringify(problems)).not.toContain('secret');
  });

  test('settings have no problems key when everything stored can be used', async () => {
    mockQuery.mockResolvedValueOnce(createQueryResult([prefsRow({ default_provider: 'claude' })]));
    expect(await getUserAiPrefsWithProblems(USER)).toStrictEqual({ defaultProvider: 'claude' });
  });

  // The refusal names these writes as the fix, so each must leave a column that reads back.
  test('a write to a column removes its invalid entries and keeps the valid ones', async () => {
    const opus = { provider: 'claude', model: 'opus' };
    mockQuery.mockResolvedValueOnce(
      createQueryResult([
        prefsRow({
          aliases: JSON.stringify({ '@keep': opus, unprefixed: opus, '@': opus, '@broken': {} }),
        }),
      ])
    );
    const dropped = await setUserAliases(USER, { '@broken': null });
    expect(dropped).toEqual({ kind: 'entries', names: ['unprefixed', '@'] });
    const [, params] = mockQuery.mock.calls[1] as unknown as [string, unknown[]];
    expect(JSON.parse(params[2] as string)).toEqual({ '@keep': opus });
  });

  test('a tier write keeps the valid stored tiers and removes the invalid ones', async () => {
    const haiku = { provider: 'claude', model: 'haiku' };
    const opus = { provider: 'claude', model: 'opus' };
    mockQuery.mockResolvedValueOnce(
      createQueryResult([prefsRow({ tiers: JSON.stringify({ small: haiku, medium: {} }) })])
    );
    expect(await setUserTiers(USER, { large: opus })).toEqual({
      kind: 'entries',
      names: ['medium'],
    });
    const [, params] = mockQuery.mock.calls[1] as unknown as [string, unknown[]];
    expect(JSON.parse(params[2] as string)).toEqual({ small: haiku, large: opus });
  });

  test('a write over a column that is not JSON reports that all of it was removed', async () => {
    mockQuery.mockResolvedValueOnce(createQueryResult([prefsRow({ tiers: '{not json' })]));
    expect(await setUserTiers(USER, { small: null })).toEqual({ kind: 'all' });
  });

  describe('setUserTiers', () => {
    test('merges patch into existing tiers and upserts', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          prefsRow({ tiers: JSON.stringify({ small: { provider: 'claude', model: 'haiku' } }) }),
        ])
      );
      await setUserTiers(USER, { large: { provider: 'claude', model: 'opus' } });
      const [sql, params] = mockQuery.mock.calls[1] as unknown as [string, unknown[]];
      expect(sql).toContain('ON CONFLICT (user_id) DO UPDATE SET tiers');
      expect(params[1]).toBe(USER);
      expect(JSON.parse(params[2] as string)).toEqual({
        small: { provider: 'claude', model: 'haiku' },
        large: { provider: 'claude', model: 'opus' },
      });
    });

    test('null unsets a tier; empty result persists NULL not {}', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          prefsRow({ tiers: JSON.stringify({ large: { provider: 'claude', model: 'opus' } }) }),
        ])
      );
      await setUserTiers(USER, { large: null });
      const [, params] = mockQuery.mock.calls[1] as unknown as [string, unknown[]];
      expect(params[2]).toBeNull();
    });
  });

  describe('setUserAliases', () => {
    test('per-key merge with null-unset', async () => {
      mockQuery.mockResolvedValueOnce(
        createQueryResult([
          prefsRow({
            aliases: JSON.stringify({
              '@fast': { provider: 'codex', model: 'gpt-5.6-sol' },
              '@deep': { provider: 'claude', model: 'opus' },
            }),
          }),
        ])
      );
      await setUserAliases(USER, {
        '@fast': null,
        '@new': { provider: 'pi', model: 'anthropic/claude-haiku-4-5' },
      });
      const [sql, params] = mockQuery.mock.calls[1] as unknown as [string, unknown[]];
      expect(sql).toContain('ON CONFLICT (user_id) DO UPDATE SET aliases');
      expect(JSON.parse(params[2] as string)).toEqual({
        '@deep': { provider: 'claude', model: 'opus' },
        '@new': { provider: 'pi', model: 'anthropic/claude-haiku-4-5' },
      });
    });
  });

  describe('setUserDefault', () => {
    test('upserts default_provider and default_model atomically', async () => {
      await setUserDefault(USER, 'codex', 'gpt-5.5');
      const [sql, params] = mockQuery.mock.calls[0] as unknown as [string, unknown[]];
      expect(sql).toContain(
        'ON CONFLICT (user_id) DO UPDATE SET default_provider = $3, default_model = $4'
      );
      expect(params[1]).toBe(USER);
      expect(params[2]).toBe('codex');
      expect(params[3]).toBe('gpt-5.5');
    });

    test('provider without model clears any previous model pin', async () => {
      await setUserDefault(USER, 'codex', null);
      const [, params] = mockQuery.mock.calls[0] as unknown as [string, unknown[]];
      expect(params[2]).toBe('codex');
      expect(params[3]).toBeNull();
    });

    test('null clears both columns', async () => {
      await setUserDefault(USER, null, null);
      const [, params] = mockQuery.mock.calls[0] as unknown as [string, unknown[]];
      expect(params[2]).toBeNull();
      expect(params[3]).toBeNull();
    });
  });

  describe('clearUserAiPrefs', () => {
    test('deletes the row', async () => {
      await clearUserAiPrefs(USER);
      const [sql, params] = mockQuery.mock.calls[0] as unknown as [string, unknown[]];
      expect(sql).toContain('DELETE FROM remote_agent_user_ai_prefs');
      expect(params).toEqual([USER]);
    });
  });
});
