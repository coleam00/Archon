/**
 * Configuration loader for Archon YAML config files
 *
 * Loading order (later overrides earlier):
 * 1. Defaults
 * 2. Global config (~/.archon/config.yaml)
 * 3. Repository config (.archon/config.yaml)
 * 4. Environment variables
 *
 * How the layers merge lives in config-merge.ts, and what each block may hold in
 * config-validation.ts.
 */
import { readFile as fsReadFile, writeFile, mkdir } from 'fs/promises';
import { join, dirname } from 'path';
import { YAMLParseError } from 'yaml';
import { createLogger, getArchonConfigPath } from '@archon/paths';
import { buildAiProfile, TIER_NAMES } from '@archon/workflows/model-validation';
import type { RawAliasEntry, TierName } from '@archon/workflows/model-validation';
import type {
  GlobalConfig,
  RepoConfig,
  MergedConfig,
  SafeConfig,
  AssistantDefaults,
  AssistantDefaultsConfig,
  ClaudeProviderDefaults,
  CodexProviderDefaults,
  PiProviderDefaults,
  RawTiersConfig,
} from './config-types';
import { logConfigWarnings, parseConfigMapping, validateConfigMapping } from './config-file';
import {
  ConfigParseError,
  InvalidConfigError,
  isConfigRecord,
  validateProviderConcurrencyConfig,
} from './config-validation';
import { patchYamlText, yamlTextReadsAs } from './config-yaml-patch';
import {
  applyEnvOverrides,
  getDefaults,
  mergeGlobalConfig,
  mergeRepoConfig,
  unusedStreamingWarnings,
} from './config-merge';

// Wrapper functions for file I/O - allows mocking without polluting fs/promises globally
export async function readConfigFile(path: string): Promise<string> {
  return fsReadFile(path, 'utf-8');
}

export async function writeConfigFile(path: string, content: string): Promise<void> {
  await writeFile(path, content, { encoding: 'utf-8' });
}

/**
 * A per-key patch for the `tiers:` config. Unlike `RawTiersConfig`, a tier value
 * may be `null` to explicitly UNSET it (RawTiersConfig can't express removal).
 * Consumed by `updateGlobalConfig({ tiers })`.
 */
export type TiersPatch = Partial<Record<TierName, RawAliasEntry | null>>;

/**
 * A per-key patch for the `aliases:` config — `null` explicitly UNSETS an
 * alias. Consumed by `updateGlobalConfig({ aliases })`.
 */
export type AliasesPatch = Record<string, RawAliasEntry | null>;

/**
 * Per-provider allowlist of fields safe to expose to web clients.
 *
 * **Allowlist (not denylist) by design.** Any field not listed here is
 * dropped on its way out. New sensitive fields on a provider default
 * config (binary paths, credentials, absolute filesystem paths, etc.)
 * are hidden by default — you have to opt in to expose them.
 *
 * Unknown provider IDs (community providers not listed below) fall back
 * to the generic empty allowlist: the web UI sees the provider exists,
 * but none of its defaults. Providers whose defaults are safe to surface
 * register their fields here.
 */
const SAFE_ASSISTANT_FIELDS: {
  [P in keyof SafeFieldOwners]: readonly (keyof SafeFieldOwners[P])[];
} = {
  claude: ['model'],
  codex: ['model', 'modelReasoningEffort', 'webSearchMode'],
  // community providers — list each field we're confident is safe to
  // show in the web UI. Unknown providers fall through with no fields.
  pi: ['model'],
};

/** Each listed field must be a key of its provider's schema-derived defaults. */
interface SafeFieldOwners {
  claude: ClaudeProviderDefaults;
  codex: CodexProviderDefaults;
  pi: PiProviderDefaults;
}

const safeFieldsByProvider: Partial<Record<string, readonly string[]>> = SAFE_ASSISTANT_FIELDS;

function toSafeAssistantDefaults(assistants: AssistantDefaults): SafeConfig['assistants'] {
  const safeAssistants: SafeConfig['assistants'] = {};

  for (const [providerId, providerDefaults] of Object.entries(assistants)) {
    if (!providerDefaults || typeof providerDefaults !== 'object') continue;

    const allowed = safeFieldsByProvider[providerId] ?? [];
    const safeDefaults: Record<string, unknown> = {};
    for (const field of allowed) {
      const value = (providerDefaults as Record<string, unknown>)[field];
      if (value !== undefined) {
        safeDefaults[field] = value;
      }
    }

    safeAssistants[providerId] = safeDefaults;
  }

  return safeAssistants;
}

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('config');
  return cachedLog;
}

// Cache for loaded configs
let cachedGlobalConfig: GlobalConfig | null = null;

/**
 * Read a config file, or `undefined` when it does not exist.
 *
 * Only a missing file falls back to defaults. An unreadable file fails the load,
 * as do invalid YAML and a block a validator refuses: degrading would silently
 * replace every setting in the file, including models and concurrency.
 */
async function readConfigFileIfPresent(configPath: string): Promise<string | undefined> {
  try {
    return await readConfigFile(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Read ~/.archon/config.yaml through its schema (`config-file.ts`), or `undefined` when it
 * does not exist. Every other failure throws, naming the file and the key. Warnings are
 * logged once per process.
 */
async function readGlobalConfig(configPath: string): Promise<GlobalConfig | undefined> {
  const content = await readConfigFileIfPresent(configPath);
  if (content === undefined) return undefined;
  const { config, warnings } = validateConfigMapping(
    parseConfigMapping(content, configPath, 'global'),
    configPath,
    'global'
  );
  logConfigWarnings(configPath, 'global', warnings);
  return config;
}

/**
 * Load global config from ~/.archon/config.yaml. A missing file loads as `{}`; loading
 * writes nothing.
 *
 * Throws when the file cannot be read or parsed, or when any block, including
 * `assistants.*`, names a value Archon cannot honour.
 */
export async function loadGlobalConfig(forceReload = false): Promise<GlobalConfig> {
  if (cachedGlobalConfig && !forceReload) {
    return cachedGlobalConfig;
  }

  const parsed = await readGlobalConfig(getArchonConfigPath());
  // A missing file is not cached, so one the operator creates later is seen by the next load.
  cachedGlobalConfig = parsed ?? null;
  return parsed ?? {};
}

async function readRepoConfig(configPath: string): Promise<RepoConfig> {
  const content = await readConfigFileIfPresent(configPath);
  if (content === undefined) return {};
  const { config, warnings } = validateConfigMapping(
    parseConfigMapping(content, configPath, 'repo'),
    configPath,
    'repo'
  );
  logConfigWarnings(configPath, 'repo', warnings);
  return config;
}

/**
 * Load repository config from .archon/config.yaml. A missing file loads as `{}`.
 *
 * Every other failure throws, naming the file: an unreadable file, invalid
 * YAML, a top level that is not a mapping, or a value the schema refuses.
 */
export async function loadRepoConfig(repoPath: string): Promise<RepoConfig> {
  return readRepoConfig(join(repoPath, '.archon', 'config.yaml'));
}

/**
 * Load fully merged configuration
 *
 * @param repoPath - Optional repository path for repo-level config
 * @returns Merged configuration with all overrides applied
 */
export async function loadConfig(repoPath?: string): Promise<MergedConfig> {
  // 1. Start with defaults
  let config = getDefaults();

  // 2. Apply global config
  const globalConfig = await loadGlobalConfig();
  // Here, not in loadGlobalConfig: that one also runs before the host sets platform policies.
  logConfigWarnings(getArchonConfigPath(), 'global', unusedStreamingWarnings(globalConfig));
  config = mergeGlobalConfig(config, globalConfig);

  // 3. Apply repo config if path provided
  let repoConfig: RepoConfig | undefined;
  if (repoPath) {
    repoConfig = await loadRepoConfig(repoPath);
    config = mergeRepoConfig(config, repoConfig);
  }

  // 4. Apply environment overrides — DEFAULT_AI_ASSISTANT is a fallback:
  //    explicit config-file settings take precedence over the env var.
  config = applyEnvOverrides(config, globalConfig, repoConfig);

  return config;
}

/**
 * Clear cached global config (useful for testing)
 */
export function clearConfigCache(): void {
  cachedGlobalConfig = null;
}

/**
 * Log current configuration (for startup)
 */
export function logConfig(config: MergedConfig): void {
  getLog().info(
    {
      assistant: config.assistant,
      streaming: config.streaming,
    },
    'config_loaded'
  );
}

/**
 * Read ~/.archon/config.yaml for a settings write: the file's actual parsed
 * content, unvalidated, so a patch can repair a bad value and every unrelated
 * key survives, where the loaders would refuse the file. Only a missing file
 * starts empty; an unreadable file, invalid YAML or a top level that is not a
 * mapping throws, because merging into `{}` would replace the operator's whole
 * file with just the patch.
 */
async function readGlobalConfigForUpdate(
  configPath: string
): Promise<{ text: string; current: GlobalConfig }> {
  const text = (await readConfigFileIfPresent(configPath)) ?? '';
  return { text, current: parseConfigMapping(text, configPath, 'global') as GlobalConfig };
}

/**
 * Apply a `tiers`, `aliases` or per-name `concurrency` patch per key: `null`
 * unsets, a value sets, an absent key keeps the existing entry as-is. Collapses
 * to `undefined` when nothing is left, so no empty block is serialized.
 */
function mergeBindingPatch<T>(
  existing: unknown,
  patch: Record<string, T | null | undefined>
): Record<string, T> | undefined {
  // Existing entries are unvalidated file content (see readGlobalConfigForUpdate);
  // the caller validates the merged result before it is written.
  const kept = isConfigRecord(existing) ? (existing as Record<string, T>) : {};
  const next: Record<string, T> = {};
  for (const [name, entry] of Object.entries(kept)) {
    if (patch[name] === undefined) next[name] = entry;
  }
  for (const [name, entry] of Object.entries(patch)) {
    if (entry !== null && entry !== undefined) next[name] = entry;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * A per-key patch for one of the `concurrency` maps (`ConcurrencyMap`): `null` unsets a number, and
 * a key the patch does not name keeps its number.
 */
type ConcurrencyNumbersPatch = Record<string, number | null>;

type ConcurrencyConfig = NonNullable<GlobalConfig['concurrency']>;

/** The `concurrency` settings that hold a number per name. */
type ConcurrencyMap = 'providers' | 'resources' | 'items';

/** Per provider: an absent field is kept, a `null` field removed (see `mergeAssistantsUpdate`). */
type AssistantsPatch = Record<string, Record<string, unknown> | undefined>;

type GlobalConfigUpdates = Partial<
  Omit<GlobalConfig, 'tiers' | 'aliases' | 'concurrency' | 'assistants'>
> & {
  assistants?: AssistantsPatch;
  tiers?: TiersPatch;
  aliases?: AliasesPatch;
  concurrency?: Omit<ConcurrencyConfig, ConcurrencyMap> &
    Partial<Record<ConcurrencyMap, ConcurrencyNumbersPatch>>;
};

/**
 * Update global config (~/.archon/config.yaml) with partial updates.
 * Reads current config, deep-merges updates, and writes back only the changed keys
 * into the existing YAML text, so comments and block layout are kept.
 * Invalidates the cached config so next loadConfig() picks up changes.
 */
export async function updateGlobalConfig(updates: GlobalConfigUpdates): Promise<void> {
  const configPath = getArchonConfigPath();

  try {
    const { text, current } = await readGlobalConfigForUpdate(configPath);
    const merged = applyGlobalConfigUpdates(current, updates);

    // Refuse to persist what the loaders would then refuse to read: a bad value
    // from the settings UI would otherwise brick every later config load, and a
    // bad block already on disk must be repaired, not kept. A write also refuses provider
    // caps that admission would refuse; that check is write-only so a bad cap on disk
    // refuses provider attempts without breaking config loads.
    validateConfigMapping(merged, configPath, 'global');
    validateProviderConcurrencyConfig(merged, configPath);

    const yaml = patchInPlace(text, current, merged, configPath);
    await mkdir(dirname(configPath), { recursive: true });
    await writeConfigFile(configPath, yaml);

    // Invalidate cache so next loadConfig() re-reads
    cachedGlobalConfig = null;

    getLog().info({ configPath }, 'config.update_completed');
  } catch (error) {
    logUpdateFailure(configPath, error);
    throw error;
  }
}

/**
 * Write `merged` into the operator's file text, keeping its comments and layout, and prove
 * the result loads back as `merged` with the loader's own parser. The patch is made with a
 * different parser than the loader reads with, and where they disagree (a `<<` merge key, a
 * repeated key, an anchor other keys share) the patch can land on a value the loader does
 * not read. Such a save is refused rather than rewritten: a file using those features is
 * hand-crafted, and a full rewrite would silently drop everything the operator wrote in it.
 */
function patchInPlace(
  text: string,
  current: GlobalConfig,
  merged: GlobalConfig,
  configPath: string
): string {
  const refuse = (cause?: unknown): ConfigParseError =>
    new ConfigParseError(
      'Global config',
      configPath,
      'cannot take this change without altering other settings (it uses YAML such as a `<<` merge key, a repeated key or a shared anchor where the change lands). Nothing was written; make the change by hand.',
      { cause }
    );
  let patched: string;
  try {
    patched = patchYamlText(text, current, merged);
  } catch (error) {
    if (error instanceof YAMLParseError) {
      throw new ConfigParseError(
        'Global config',
        configPath,
        `is not valid YAML (${error.message}).`,
        {
          cause: error,
        }
      );
    }
    throw refuse(error);
  }
  if (!yamlTextReadsAs(patched, merged)) throw refuse();
  return patched;
}

/** Deep-merge: only overwrite defined keys. */
function applyGlobalConfigUpdates(
  current: GlobalConfig,
  updates: GlobalConfigUpdates
): GlobalConfig {
  const merged: GlobalConfig = { ...current };

  if (updates.botName !== undefined) merged.botName = updates.botName;
  if (updates.defaultAssistant !== undefined) merged.defaultAssistant = updates.defaultAssistant;

  if (updates.assistants) merged.assistants = mergeAssistantsUpdate(current, updates.assistants);

  if (updates.streaming) {
    merged.streaming = { ...current.streaming, ...updates.streaming };
  }

  if (updates.concurrency) {
    const { providers, resources, items, ...rest } = updates.concurrency;
    merged.concurrency = { ...current.concurrency, ...rest };
    // Per-key, like tiers: setting one provider's cap or one resource's number must not
    // drop another's.
    const patches = { providers, resources, items };
    for (const map of ['providers', 'resources', 'items'] satisfies ConcurrencyMap[]) {
      const patch = patches[map];
      if (patch) merged.concurrency[map] = mergeBindingPatch(current.concurrency?.[map], patch);
    }
  }

  if (updates.workflows) {
    merged.workflows = {
      ...(isConfigRecord(current.workflows) ? current.workflows : {}),
      ...updates.workflows,
    };
  }

  if (updates.tiers) {
    // Per-key merge: `null` unsets a tier, a value sets it, and an absent key
    // (`undefined`) preserves the existing entry — including one that is not a
    // valid tier, which validation then refuses rather than dropping.
    merged.tiers = mergeBindingPatch(current.tiers, updates.tiers);
  }

  if (updates.aliases) {
    merged.aliases = mergeBindingPatch(current.aliases, updates.aliases);
  }

  return merged;
}

/**
 * Merge an assistants patch into what is on disk. Only the patched providers change; every
 * other entry is kept exactly as written, including a `null` slot or one validation then
 * refuses, so saving one provider's model never rewrites another provider's setting. Within a
 * patched provider an absent field is kept and a `null` field is removed, as a `null` tier is.
 */
function mergeAssistantsUpdate(
  current: GlobalConfig,
  patch: AssistantsPatch
): AssistantDefaultsConfig {
  const onDisk: AssistantDefaultsConfig = isConfigRecord(current.assistants)
    ? current.assistants
    : {};
  const assistants: AssistantDefaultsConfig = { ...onDisk };
  for (const [provider, update] of Object.entries(patch)) {
    if (!update) continue;
    const existing = onDisk[provider];
    const entry: Record<string, unknown> = {
      ...(isConfigRecord(existing) ? existing : {}),
      ...update,
    };
    for (const [field, value] of Object.entries(update)) {
      if (value === null) delete entry[field];
    }
    assistants[provider] = entry;
  }
  return assistants;
}

function logUpdateFailure(configPath: string, error: unknown): void {
  const err = error as { code?: string; message?: string };

  if (error instanceof InvalidConfigError) {
    getLog().warn({ configPath, err: error }, 'config.update_refused');
  } else if (err.code === 'EACCES' || err.code === 'EPERM') {
    getLog().error({ configPath, err: error, code: err.code }, 'config.update_permission_denied');
  } else {
    getLog().error({ configPath, err: error }, 'config.update_failed');
  }
}

/**
 * Built-in tier presets (small/medium/large) for a provider, from
 * tier-defaults.json via buildAiProfile. Lets the settings UI show what an
 * unset tier resolves to. Never throws — an unknown/odd provider (or a throw)
 * yields `undefined` (every consumer uses optional chaining).
 */
function tierDefaultsFor(provider: string | undefined): RawTiersConfig | undefined {
  try {
    const profile = buildAiProfile(provider);
    const out: RawTiersConfig = {};
    for (const tier of TIER_NAMES) {
      const preset = profile.aliases[tier];
      if (preset) {
        out[tier] = {
          provider: preset.provider,
          model: preset.model,
          ...(preset.effort !== undefined ? { effort: preset.effort } : {}),
        };
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch (error) {
    getLog().warn({ provider, err: error }, 'config.tier_defaults_failed');
    return undefined;
  }
}

/**
 * Project a MergedConfig to a SafeConfig suitable for sending to web clients.
 * Strips filesystem paths and any other server-internal fields.
 */
export function toSafeConfig(config: MergedConfig): SafeConfig {
  return {
    botName: config.botName,
    assistant: config.assistant,
    assistants: toSafeAssistantDefaults(config.assistants),
    streaming: { ...config.streaming },
    concurrency: { maxConversations: config.concurrency.maxConversations },
    defaults: {
      loadDefaultCommands: config.defaults.loadDefaultCommands,
      loadDefaultWorkflows: config.defaults.loadDefaultWorkflows,
    },
    tiers: config.tiers,
    tierDefaults: tierDefaultsFor(config.assistant),
    aliases: config.aliases,
  };
}
