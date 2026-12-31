// @archon-test-isolated
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { getLogLevel, setLogLevel, setLogSink } from '@archon/paths';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { UserAiPrefsError } from '@archon/workflows/base-ai-profile';
import { ALIAS_NAME_RULE } from '@archon/workflows/model-validation';
import { useScratchHomeDatabase } from '../test/scratch-home-database';
import { getDatabase } from './connection';
import {
  getUserAiPrefs,
  getUserAiPrefsWithProblems,
  requireUserAiPrefs,
  setUserTiers,
  setUserAliases,
  setUserDefault,
} from './user-ai-prefs-store';

// The real logger, serialized as it would be written, whatever LOG_LEVEL the run inherited.
const logLines: string[] = [];
const inheritedLogLevel = getLogLevel();
setLogLevel('info');
setLogSink(line => logLines.push(line));
afterAll(() => {
  setLogSink(undefined);
  setLogLevel(inheritedLogLevel);
});

interface LogEntry {
  msg: string;
  column?: string;
  err?: { message: string };
}

function logged(event: string): LogEntry[] {
  return logLines.map(line => JSON.parse(line) as LogEntry).filter(entry => entry.msg === event);
}

registerBuiltinProviders();
useScratchHomeDatabase();

const haiku = { provider: 'claude', model: 'haiku' };
const opus = { provider: 'claude', model: 'opus' };
const codexFast = { provider: 'codex', model: 'gpt-5.6-sol' };

let user = '';

async function insertUser(): Promise<string> {
  const { rows } = await getDatabase().query<{ id: string }>(
    "INSERT INTO remote_agent_users (display_name) VALUES ('test') RETURNING id"
  );
  return rows[0].id;
}

interface RawPrefs {
  tiers?: string;
  aliases?: string;
  default_provider?: string;
  default_model?: string;
}

/** Replace the user's row with raw column values, so a test can store what the store refuses to. */
async function storePrefs(raw: RawPrefs): Promise<void> {
  await getDatabase().query('DELETE FROM remote_agent_user_ai_prefs WHERE user_id = $1', [user]);
  await getDatabase().query(
    `INSERT INTO remote_agent_user_ai_prefs (user_id, tiers, aliases, default_provider, default_model)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      user,
      raw.tiers ?? null,
      raw.aliases ?? null,
      raw.default_provider ?? null,
      raw.default_model ?? null,
    ]
  );
  logLines.length = 0;
}

async function storedColumn(column: 'tiers' | 'aliases'): Promise<string | null> {
  const { rows } = await getDatabase().query<{ tiers: string | null; aliases: string | null }>(
    'SELECT tiers, aliases FROM remote_agent_user_ai_prefs WHERE user_id = $1',
    [user]
  );
  return rows[0][column];
}

describe('user-ai-prefs-store', () => {
  beforeEach(async () => {
    user = await insertUser();
    logLines.length = 0;
  });

  describe('getUserAiPrefs', () => {
    test('returns {} when the user has no row, whatever another user stored', async () => {
      await setUserDefault(await insertUser(), 'claude', 'opus');
      expect(await getUserAiPrefs(user)).toEqual({});
    });

    test('parses JSON columns, default_provider, and default_model', async () => {
      await storePrefs({
        tiers: JSON.stringify({ large: opus }),
        aliases: JSON.stringify({ '@fast': codexFast }),
        default_provider: 'codex',
        default_model: 'gpt-5.5',
      });
      expect(await getUserAiPrefs(user)).toEqual({
        tiers: { large: opus },
        aliases: { '@fast': codexFast },
        defaultProvider: 'codex',
        defaultModel: 'gpt-5.5',
      });
    });

    test('omits fields that are NULL', async () => {
      await storePrefs({ tiers: JSON.stringify({ small: haiku }) });
      expect(await getUserAiPrefs(user)).toStrictEqual({ tiers: { small: haiku } });
    });

    test('treats a corrupt JSON column as unset', async () => {
      await storePrefs({ tiers: '{not json' });
      expect((await getUserAiPrefs(user)).tiers).toBeUndefined();
    });

    test.each(['tiers', 'aliases'] as const)(
      'treats retired thinking in stored %s as unset without discarding other preferences',
      async column => {
        const otherColumn = column === 'tiers' ? 'aliases' : 'tiers';
        const invalid =
          column === 'tiers'
            ? { medium: { provider: 'claude', model: 'sonnet', thinking: 'adaptive' } }
            : { '@deep': { provider: 'claude', model: 'opus', thinking: 'adaptive' } };
        const valid = otherColumn === 'tiers' ? { small: haiku } : { '@fast': codexFast };
        await storePrefs({
          [column]: JSON.stringify(invalid),
          [otherColumn]: JSON.stringify(valid),
          default_provider: 'codex',
          default_model: 'gpt-5.5',
        });

        const result = await getUserAiPrefs(user);

        expect(result[column]).toBeUndefined();
        expect(result[otherColumn]).toEqual(valid);
        expect(result.defaultProvider).toBe('codex');
        expect(result.defaultModel).toBe('gpt-5.5');
        const [refusal, ...others] = logged('db.user_ai_prefs_validation_failed');
        expect(others).toEqual([]);
        expect(refusal?.column).toBe(column);
        expect(refusal?.err?.message).toMatch(/thinking.*effort:/);
      }
    );

    test('a failed read is reported', async () => {
      await getDatabase().query('DROP TABLE remote_agent_user_ai_prefs');
      await expect(getUserAiPrefs(user)).rejects.toThrow();
      expect(logged('db.user_ai_prefs_read_failed')).toHaveLength(1);
    });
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
        await storePrefs({ [column]: raw });
        const error = await requireUserAiPrefs(user).catch((e: unknown) => e);
        if (!(error instanceof UserAiPrefsError)) throw new Error('expected a refusal');
        expect(error.problem).toContain(column);

        expect(await getUserAiPrefs(user)).toEqual({});
        expect(logged('db.user_ai_prefs_validation_failed')).toHaveLength(1);
        expect(Bun.inspect(error, { depth: 10 })).not.toContain('secret-model');
        expect(logLines.join('\n')).not.toContain('secret-model');
      }
    );

    test('an alias name that breaks the rule is refused with the rule, not the name', async () => {
      await storePrefs({ aliases: JSON.stringify({ '@': opus }) });
      const error = await requireUserAiPrefs(user).catch((e: unknown) => e);
      if (!(error instanceof UserAiPrefsError)) throw new Error('expected a refusal');
      expect(error.problem).toContain(ALIAS_NAME_RULE);
    });
  });

  test.each([
    ['an empty provider', { default_provider: '' }],
    ['a provider that is not installed', { default_provider: 'secret-provider' }],
    ['an empty model', { default_provider: 'claude', default_model: '' }],
    ['a model without a provider', { default_model: 'secret-model' }],
  ])(
    'a stored default with %s is unusable without naming it; settings still open',
    async (_case, raw) => {
      await storePrefs(raw);
      const { defaultProvider, unusableDefault } = await requireUserAiPrefs(user);
      expect(defaultProvider).toBeUndefined();
      expect(unusableDefault?.fix).toContain('archon ai default');
      expect(Bun.inspect(unusableDefault)).not.toContain('secret');
      await expect(getUserAiPrefs(user)).resolves.toBeDefined();
    }
  );

  test('an entry whose provider is not installed is unusable by name, and other writes keep it', async () => {
    const retired = { provider: 'secret-provider', model: 'secret-model' };
    await storePrefs({
      tiers: JSON.stringify({ large: retired }),
      aliases: JSON.stringify({ '@fine': opus, '@retired': retired }),
    });
    const { unusable } = await requireUserAiPrefs(user);
    expect(Object.keys(unusable ?? {}).sort()).toEqual(['@retired', 'large']);
    expect(unusable?.['@retired']?.fix).toContain('archon ai alias set @retired');
    expect(unusable?.large?.fix).toContain('archon ai tier set large');
    expect(Bun.inspect(unusable, { depth: 10 })).not.toContain('secret');

    expect(await setUserAliases(user, { '@new': opus })).toBeUndefined();
    expect(await getUserAiPrefs(user)).toEqual({
      tiers: { large: retired },
      aliases: { '@fine': opus, '@retired': retired, '@new': opus },
    });

    // The fix the refusal names: set the entry again by name.
    await setUserAliases(user, { '@retired': opus });
    expect((await getUserAiPrefs(user)).aliases).toEqual({
      '@fine': opus,
      '@retired': opus,
      '@new': opus,
    });
  });

  test('settings list every problem at once, in the words a run is refused with', async () => {
    const retired = { provider: 'secret-provider', model: 'secret-model' };
    const broken = {
      tiers: JSON.stringify({ small: {}, large: retired }),
      aliases: JSON.stringify({ '@retired': retired }),
      default_provider: 'secret-provider',
    };
    await storePrefs(broken);
    const { problems } = await getUserAiPrefsWithProblems(user);
    const refusal = await requireUserAiPrefs(user).catch((e: unknown) => e);
    // Without the invalid tier the rest is refused one lookup at a time.
    await storePrefs({ ...broken, tiers: JSON.stringify({ large: retired }) });
    const { unusable, unusableDefault } = await requireUserAiPrefs(user);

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
    await setUserDefault(user, 'claude', null);
    expect(await getUserAiPrefsWithProblems(user)).toStrictEqual({ defaultProvider: 'claude' });
  });

  // The refusal names these writes as the fix, so each must leave a column that reads back.
  test('a write to a column removes its invalid entries and keeps the valid ones', async () => {
    await storePrefs({
      aliases: JSON.stringify({ '@keep': opus, unprefixed: opus, '@': opus, '@broken': {} }),
    });
    const dropped = await setUserAliases(user, { '@broken': null });
    expect(dropped).toEqual({ kind: 'entries', names: ['unprefixed', '@'] });
    expect(await requireUserAiPrefs(user)).toEqual({ aliases: { '@keep': opus } });
  });

  test('a tier write keeps the valid stored tiers and removes the invalid ones', async () => {
    await storePrefs({ tiers: JSON.stringify({ small: haiku, medium: {} }) });
    expect(await setUserTiers(user, { large: opus })).toEqual({
      kind: 'entries',
      names: ['medium'],
    });
    expect(await requireUserAiPrefs(user)).toEqual({ tiers: { small: haiku, large: opus } });
  });

  test('a write over a column that is not JSON reports that all of it was removed', async () => {
    await storePrefs({ tiers: '{not json' });
    expect(await setUserTiers(user, { small: null })).toEqual({ kind: 'all' });
    expect(await requireUserAiPrefs(user)).toEqual({});
  });

  test('a write to one preference keeps the others', async () => {
    await setUserTiers(user, { small: haiku });
    await setUserAliases(user, { '@fast': codexFast });
    await setUserDefault(user, 'codex', 'gpt-5.5');
    const stored = {
      tiers: { small: haiku },
      aliases: { '@fast': codexFast },
      defaultProvider: 'codex',
      defaultModel: 'gpt-5.5',
    };
    expect(await getUserAiPrefs(user)).toEqual(stored);

    await setUserTiers(user, { small: opus });
    const newTiers = { ...stored, tiers: { small: opus } };
    expect(await getUserAiPrefs(user)).toEqual(newTiers);

    await setUserAliases(user, { '@fast': haiku });
    const newAliases = { ...newTiers, aliases: { '@fast': haiku } };
    expect(await getUserAiPrefs(user)).toEqual(newAliases);

    await setUserDefault(user, 'claude', 'opus');
    expect(await getUserAiPrefs(user)).toEqual({
      ...newAliases,
      defaultProvider: 'claude',
      defaultModel: 'opus',
    });
  });

  test.each([
    ['tiers', () => setUserTiers('no-such-user', { small: haiku })],
    ['default', () => setUserDefault('no-such-user', 'claude', null)],
  ])('a failed write of %s is reported', async (column, write) => {
    await expect(write()).rejects.toThrow();
    expect(logged('db.user_ai_prefs_write_failed')).toEqual([expect.objectContaining({ column })]);
  });

  describe('setUserTiers', () => {
    test('merges patch into existing tiers', async () => {
      await setUserTiers(user, { small: haiku });
      await setUserTiers(user, { large: opus });
      expect(await getUserAiPrefs(user)).toEqual({ tiers: { small: haiku, large: opus } });
    });

    test('null unsets a tier; empty result persists NULL not {}', async () => {
      await setUserTiers(user, { large: opus });
      await setUserTiers(user, { large: null });
      expect(await getUserAiPrefs(user)).toStrictEqual({});
      expect(await storedColumn('tiers')).toBeNull();
    });
  });

  describe('setUserAliases', () => {
    test('per-key merge with null-unset', async () => {
      const piHaiku = { provider: 'pi', model: 'anthropic/claude-haiku-4-5' };
      await setUserAliases(user, { '@fast': codexFast, '@deep': opus });
      await setUserAliases(user, { '@fast': null, '@new': piHaiku });
      expect(await getUserAiPrefs(user)).toEqual({ aliases: { '@deep': opus, '@new': piHaiku } });
    });

    test('null unsets an alias; empty result persists NULL not {}', async () => {
      await setUserAliases(user, { '@fast': codexFast });
      await setUserAliases(user, { '@fast': null });
      expect(await getUserAiPrefs(user)).toStrictEqual({});
      expect(await storedColumn('aliases')).toBeNull();
    });
  });

  // Each starts from a stored pair, so the write updates the row instead of inserting it.
  describe('setUserDefault', () => {
    beforeEach(() => setUserDefault(user, 'claude', 'opus'));

    test('sets provider and model together', async () => {
      await setUserDefault(user, 'codex', 'gpt-5.5');
      expect(await getUserAiPrefs(user)).toStrictEqual({
        defaultProvider: 'codex',
        defaultModel: 'gpt-5.5',
      });
    });

    test('a rejected model change leaves the original pair', async () => {
      const original = { defaultProvider: 'claude', defaultModel: 'opus' };
      expect(await getUserAiPrefs(user)).toStrictEqual(original);
      await getDatabase().query(
        `CREATE TRIGGER reject_model BEFORE UPDATE OF default_model ON remote_agent_user_ai_prefs
         WHEN NEW.default_model = 'gpt-5.5'
         BEGIN SELECT RAISE(ABORT, 'rejected model'); END`
      );

      await expect(setUserDefault(user, 'codex', 'gpt-5.5')).rejects.toThrow('rejected model');

      expect(await getUserAiPrefs(user)).toStrictEqual(original);
    });

    test('provider without model clears any previous model pin', async () => {
      await setUserDefault(user, 'codex', null);
      expect(await getUserAiPrefs(user)).toStrictEqual({ defaultProvider: 'codex' });
    });

    test('null clears both columns', async () => {
      await setUserDefault(user, null, null);
      expect(await getUserAiPrefs(user)).toStrictEqual({});
    });
  });
});
