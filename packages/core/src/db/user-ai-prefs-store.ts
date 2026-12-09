/**
 * Storage for per-user AI preferences (Phase 3) — personal model tiers,
 * `@custom` aliases, and default assistant. NON-encrypted: model names are
 * not secrets, so this mirrors the codebase_env_vars store (pool/$N/dialect),
 * not the encrypted provider-key store. One row per user (`UNIQUE(user_id)`).
 *
 * `tiers` / `aliases` are JSON-as-TEXT columns — `JSON.stringify` on write,
 * `JSON.parse` on read — so SQLite and Postgres behave identically. An empty
 * map is persisted as NULL (never `'{}'`).
 *
 * Write validation of alias names and providers belongs to the callers
 * (routes + CLI). Stored tier and alias shapes are validated again on read so
 * legacy or corrupt JSON cannot escape as typed preferences.
 */
import { pool, getDialect } from './connection';
import { createLogger } from '@archon/paths';
import { isRegisteredProvider } from '@archon/providers';
import { UserAiPrefsError, type UserAiPrefsLayer } from '@archon/workflows/base-ai-profile';
import { aliasNameError } from '@archon/workflows/model-validation';
import {
  modelAliasPresetSchema,
  tierNameSchema,
  type RawAliasEntry,
  type RawAliasesConfig,
  type RawTiersConfig,
  type TierName,
} from '@archon/workflows/schemas/model-binding';
import { z, type ZodType } from 'zod';
import type { DroppedUserAiPrefs } from '../schemas/dropped-user-ai-prefs';
import type { StoredAiPrefProblem } from '../schemas/stored-ai-pref-problem';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.user-ai-prefs');
  return cachedLog;
}

/** A user's stored AI preferences. Absent fields mean "no override". */
export interface UserAiPrefs {
  tiers?: RawTiersConfig;
  aliases?: RawAliasesConfig;
  defaultProvider?: string;
  /**
   * Per-user default CHAT model (#1998) — replaces the `large`-tier lookup at
   * the chat call-site only (workflows still resolve `large`). Only meaningful
   * together with `defaultProvider`; written atomically with it (see
   * {@link setUserDefault}).
   */
  defaultModel?: string;
}

/** Per-key patch: `null` unsets a key, an entry upserts it. */
export type UserTiersPatch = Partial<Record<TierName, RawAliasEntry | null>>;
export type UserAliasesPatch = Record<string, RawAliasEntry | null>;

const userAliasNameSchema = z.string().refine(name => aliasNameError(name) === null);

interface ColumnProblem {
  /** Why the column is not valid. Names fields, never stored values. */
  error: Error;
  /** The stored entries that are left out. */
  dropped: DroppedUserAiPrefs;
}

function unparsed(reason: string): StoredEntries {
  return { valid: {}, problem: { error: new Error(reason), dropped: { kind: 'all' } } };
}

interface StoredEntries {
  /** The entries that are valid on their own. */
  valid: Record<string, RawAliasEntry>;
  problem?: ColumnProblem;
}

function parseEntriesColumn(
  column: 'tiers' | 'aliases',
  raw: string | null,
  nameSchema: ZodType<string>
): StoredEntries {
  if (raw === null) return { valid: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The parser's message quotes the stored text.
    return unparsed(`Stored '${column}' is not JSON`);
  }
  const entries = z.record(z.string(), z.unknown()).safeParse(parsed);
  if (!entries.success) {
    return unparsed(`Stored '${column}' is not an object`);
  }

  const valid: Record<string, RawAliasEntry> = {};
  const names: string[] = [];
  const problems: string[] = [];
  for (const [storedName, storedEntry] of Object.entries(entries.data)) {
    const name = nameSchema.safeParse(storedName);
    const entry = modelAliasPresetSchema.safeParse(storedEntry);
    if (name.success && entry.success) valid[name.data] = entry.data;
    else names.push(storedName);
    if (!name.success) problems.push('an entry name is not valid');
    for (const issue of entry.error?.issues ?? []) {
      problems.push(`${issue.path.join('.') || 'entry'}: ${issue.message}`);
    }
  }
  if (names.length === 0) return { valid };
  return {
    valid,
    problem: {
      error: new Error(`Stored '${column}' is not valid: ${problems.join('; ')}`),
      dropped: { kind: 'entries', names },
    },
  };
}

/** The columns of a `remote_agent_user_ai_prefs` row this store reads. */
interface UserAiPrefsRow {
  tiers: string | null;
  aliases: string | null;
  default_provider: string | null;
  default_model: string | null;
}

interface StoredUserAiPrefs {
  /** Everything stored that a settings surface can show. */
  prefs: UserAiPrefs;
  problems: { tiers?: ColumnProblem; aliases?: ColumnProblem };
}

async function readStoredUserAiPrefs(userId: string): Promise<StoredUserAiPrefs> {
  let result: Awaited<ReturnType<typeof pool.query<UserAiPrefsRow>>>;
  try {
    result = await pool.query<UserAiPrefsRow>(
      'SELECT * FROM remote_agent_user_ai_prefs WHERE user_id = $1',
      [userId]
    );
  } catch (err) {
    getLog().error({ err: err as Error, userId }, 'db.user_ai_prefs_read_failed');
    throw err;
  }
  const row = result.rows[0];
  if (!row) return { prefs: {}, problems: {} };
  const tiers = parseEntriesColumn('tiers', row.tiers, tierNameSchema);
  const aliases = parseEntriesColumn('aliases', row.aliases, userAliasNameSchema);
  return {
    prefs: {
      ...(Object.keys(tiers.valid).length > 0 ? { tiers: tiers.valid } : {}),
      ...(Object.keys(aliases.valid).length > 0 ? { aliases: aliases.valid } : {}),
      ...(row.default_provider !== null ? { defaultProvider: row.default_provider } : {}),
      ...(row.default_model !== null ? { defaultModel: row.default_model } : {}),
    },
    problems: { tiers: tiers.problem, aliases: aliases.problem },
  };
}

interface UnusablePref extends Omit<StoredAiPrefProblem, 'problem'> {
  error: UserAiPrefsError;
}

/** Everything stored that cannot be used: what Settings shows, and what a lookup refuses. */
function unusablePrefs({ prefs, problems }: StoredUserAiPrefs): UnusablePref[] {
  const found: UnusablePref[] = [];
  for (const part of ['tiers', 'aliases'] as const) {
    const invalid = problems[part];
    if (invalid) found.push({ part, error: new UserAiPrefsError(part, invalid.error) });
  }
  const unusableDefault = defaultProblem(prefs);
  if (unusableDefault) found.push({ part: 'default', error: unusableDefault });
  for (const part of ['tiers', 'aliases'] as const) {
    for (const [name, entry] of Object.entries(prefs[part] ?? {})) {
      if (isRegisteredProvider(entry.provider)) continue;
      const cause = new Error('A stored entry names a provider that is not installed');
      found.push({ part, name, error: new UserAiPrefsError({ uninstalled: name }, cause) });
    }
  }
  return found;
}

async function readPrefsForSettings(userId: string): Promise<StoredUserAiPrefs> {
  const stored = await readStoredUserAiPrefs(userId);
  for (const column of ['tiers', 'aliases'] as const) {
    const err = stored.problems[column]?.error;
    if (err) getLog().error({ err, userId, column }, 'db.user_ai_prefs_validation_failed');
  }
  return stored;
}

/**
 * The preferences a settings surface shows and edits: `{}` without a row, and without the
 * entries that are not valid, so the settings still open and the next write to the column
 * removes those entries. To resolve a model, use {@link requireUserAiPrefs}.
 */
export async function getUserAiPrefs(userId: string): Promise<UserAiPrefs> {
  return (await readPrefsForSettings(userId)).prefs;
}

/** {@link getUserAiPrefs}, and why what is stored cannot be used; no `problems` when it can. */
export async function getUserAiPrefsWithProblems(
  userId: string
): Promise<UserAiPrefs & { problems?: StoredAiPrefProblem[] }> {
  const stored = await readPrefsForSettings(userId);
  const problems = unusablePrefs(stored).map(({ error, ...where }) => ({
    ...where,
    problem: error.problem,
  }));
  return { ...stored.prefs, ...(problems.length > 0 ? { problems } : {}) };
}

/**
 * The preferences a run or chat resolves models with. Throws {@link UserAiPrefsError} when
 * the stored tiers or aliases are not valid, since leaving one out would pick another model.
 * A tier or alias whose provider is not installed is valid but `unusable`: it refuses only a
 * lookup of its name, and stays stored for when the provider is installed again. A default
 * that cannot be used refuses only what resolves through the default.
 */
export async function requireUserAiPrefs(userId: string): Promise<UserAiPrefs & UserAiPrefsLayer> {
  const stored = await readStoredUserAiPrefs(userId);
  const unusable: Record<string, UserAiPrefsError> = {};
  let unusableDefault: UserAiPrefsError | undefined;
  for (const { part, name, error } of unusablePrefs(stored)) {
    if (name !== undefined) unusable[name] = error;
    else if (part === 'default') unusableDefault = error;
    else throw error;
  }
  return {
    ...stored.prefs,
    ...(unusableDefault ? { defaultProvider: undefined, unusableDefault } : {}),
    ...(Object.keys(unusable).length > 0 ? { unusable } : {}),
  };
}

/** Only SQL NULL is unset, and a model is only ever stored with its provider. */
function defaultProblem({
  defaultProvider,
  defaultModel,
}: UserAiPrefs): UserAiPrefsError | undefined {
  const reason =
    defaultProvider === undefined
      ? defaultModel !== undefined && 'has a model without a provider'
      : !isRegisteredProvider(defaultProvider)
        ? 'names a provider that is not installed'
        : defaultModel === '' && 'has an empty model';
  if (!reason) return undefined;
  return new UserAiPrefsError(
    'default provider or model',
    new Error(`The stored default ${reason}`)
  );
}

/** Upsert one column on the user's row (creates the row when absent). */
async function upsertPrefsColumn(
  userId: string,
  column: 'tiers' | 'aliases',
  value: string | null
): Promise<void> {
  const dialect = getDialect();
  const id = dialect.generateUuid();
  try {
    // `column` is a closed literal union — never user input.
    await pool.query(
      `INSERT INTO remote_agent_user_ai_prefs (id, user_id, ${column})
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET ${column} = $3, updated_at = ${dialect.now()}`,
      [id, userId, value]
    );
  } catch (err) {
    getLog().error({ err: err as Error, userId, column }, 'db.user_ai_prefs_write_failed');
    throw err;
  }
  getLog().debug({ userId, column }, 'db.user_ai_prefs_set_completed');
}

/** Serialize a merged map: empty object → NULL (never persist `'{}'`). */
function toJsonOrNull(map: Partial<Record<string, RawAliasEntry>>): string | null {
  return Object.keys(map).length > 0 ? JSON.stringify(map) : null;
}

/** Apply a per-key patch (`null` = unset) on top of the stored map. */
function applyPatch<K extends string>(
  current: Partial<Record<K, RawAliasEntry>>,
  patch: Partial<Record<K, RawAliasEntry | null>>
): Partial<Record<K, RawAliasEntry>> {
  const merged: Partial<Record<K, RawAliasEntry>> = {};
  for (const name in current) {
    const entry = current[name];
    if (entry !== undefined && patch[name] !== null) merged[name] = entry;
  }
  for (const name in patch) {
    const entry = patch[name];
    if (entry !== null && entry !== undefined) merged[name] = entry;
  }
  return merged;
}

/** Entries the patch itself sets or unsets were changed on request, not dropped. */
function droppedBesidesPatch(
  dropped: DroppedUserAiPrefs | undefined,
  patch: Record<string, unknown>
): DroppedUserAiPrefs | undefined {
  if (dropped?.kind !== 'entries') return dropped;
  const names = dropped.names.filter(name => !Object.hasOwn(patch, name));
  return names.length > 0 ? { kind: 'entries', names } : undefined;
}

/**
 * Per-key merge of the user's tier overrides (`null` unsets a tier). Returns the stored
 * tiers it removed because they were not valid.
 *
 * KNOWN LIMITATION: the merge is a non-atomic read-modify-write — two
 * concurrent saves by the SAME user (double-click, two tabs) can drop the
 * other write's keys. Last-write-wins on a single user's own preferences is
 * an acceptable failure mode for now; revisit with a transaction/`FOR UPDATE`
 * (or SQL-side JSON merge on Postgres) if the multi-user smoke surfaces it.
 */
export async function setUserTiers(
  userId: string,
  patch: UserTiersPatch
): Promise<DroppedUserAiPrefs | undefined> {
  const { prefs, problems } = await readStoredUserAiPrefs(userId);
  const merged = applyPatch(prefs.tiers ?? {}, patch);
  await upsertPrefsColumn(userId, 'tiers', toJsonOrNull(merged));
  return droppedBesidesPatch(problems.tiers?.dropped, patch);
}

/**
 * Per-key merge of the user's `@custom` aliases (`null` unsets an alias). Returns the
 * stored aliases it removed because they were not valid.
 * Same non-atomic read-modify-write caveat as {@link setUserTiers}.
 */
export async function setUserAliases(
  userId: string,
  patch: UserAliasesPatch
): Promise<DroppedUserAiPrefs | undefined> {
  const { prefs, problems } = await readStoredUserAiPrefs(userId);
  const merged = applyPatch(prefs.aliases ?? {}, patch);
  await upsertPrefsColumn(userId, 'aliases', toJsonOrNull(merged));
  return droppedBesidesPatch(problems.aliases?.dropped, patch);
}

/**
 * Set (or clear with `null`) the user's default assistant + default chat
 * model. The two columns are ALWAYS written together: a model pin is only
 * meaningful for the provider it was set with, so preserving an old model
 * across a provider switch would let a stale pin ride the new provider.
 * Callers enforce "model requires a provider" before reaching the store.
 */
export async function setUserDefault(
  userId: string,
  provider: string | null,
  model: string | null
): Promise<void> {
  const dialect = getDialect();
  const id = dialect.generateUuid();
  try {
    await pool.query(
      `INSERT INTO remote_agent_user_ai_prefs (id, user_id, default_provider, default_model)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET default_provider = $3, default_model = $4, updated_at = ${dialect.now()}`,
      [id, userId, provider, model]
    );
  } catch (err) {
    getLog().error(
      { err: err as Error, userId, column: 'default' },
      'db.user_ai_prefs_write_failed'
    );
    throw err;
  }
  getLog().debug({ userId, column: 'default' }, 'db.user_ai_prefs_set_completed');
}

/** Delete the user's prefs row entirely. Idempotent. */
export async function clearUserAiPrefs(userId: string): Promise<void> {
  await pool.query('DELETE FROM remote_agent_user_ai_prefs WHERE user_id = $1', [userId]);
  getLog().debug({ userId }, 'db.user_ai_prefs_clear_completed');
}
