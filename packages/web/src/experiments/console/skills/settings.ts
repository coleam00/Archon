import { validateModelEfforts } from './providers';
import type {
  AssistantConfigForm,
  SettingsScope,
  TiersForm,
  AliasRowForm,
} from '../primitives/settings';
export type {
  AssistantConfigForm,
  TierRowForm,
  TiersForm,
  SettingsScope,
  AliasRowForm,
} from '../primitives/settings';
import { requestJson } from '../lib/http';
import type { components } from '@/lib/api.generated';
import { TIER_ORDER, type TierName } from '../lib/tiers';

/**
 * Installation-wide settings skills: assistant config + system health/version.
 *
 * Mirrors the envVars skill (requestJson + method). Types come from the generated
 * OpenAPI spec (`@/lib/api.generated`) — never `@/lib/api` — so the console stays
 * inside its isolation boundary. Two write scopes: the /api/config/* verbs
 * persist install-wide to ~/.archon/config.yaml (no repo overrides), and the
 * /api/auth/me/ai-prefs* verbs persist the caller's per-user prefs row.
 */

export type SafeConfig = components['schemas']['SafeConfig'];
export type ConfigResponse = components['schemas']['ConfigResponse'];
export type UpdateAssistantConfigBody = components['schemas']['UpdateAssistantConfigBody'];
export type HealthResponse = components['schemas']['HealthResponse'];
export type UpdateCheckResponse = components['schemas']['UpdateCheckResponse'];

export function getConfig(): Promise<ConfigResponse> {
  return requestJson('/api/config', 'get');
}

export function updateAssistantConfig(body: UpdateAssistantConfigBody): Promise<ConfigResponse> {
  return requestJson('/api/config/assistants', 'patch', { body });
}

export function getHealth(): Promise<HealthResponse> {
  return requestJson('/api/health', 'get');
}

export function getUpdateCheck(): Promise<UpdateCheckResponse> {
  return requestJson('/api/update-check', 'get');
}

async function buildCodexDefaultsUpdate(
  form: AssistantConfigForm,
  model: string,
  previousCodex?: SafeConfig['assistants'][string]
): Promise<Record<string, unknown>> {
  const entry: Record<string, unknown> = {};
  if (form.modelReasoningEffort !== '') {
    const savedEffort = previousCodex?.modelReasoningEffort;
    const saved = {
      provider: 'codex',
      model: typeof previousCodex?.model === 'string' ? previousCodex.model.trim() : '',
      effort: typeof savedEffort === 'string' ? savedEffort : undefined,
    };
    await validateModelEfforts(
      'install',
      { codex: { ...saved, model: model || saved.model, effort: form.modelReasoningEffort } },
      { codex: saved }
    );
    entry.modelReasoningEffort = form.modelReasoningEffort;
  } else if (typeof previousCodex?.modelReasoningEffort === 'string') {
    entry.modelReasoningEffort = null;
  }
  if (form.webSearchMode !== '') entry.webSearchMode = form.webSearchMode;
  return entry;
}

/**
 * Omits blank model IDs so an empty field preserves the saved model.
 * An explicit null clears the saved Codex effort so the provider can supply its default.
 */
export async function buildAssistantUpdate(
  form: AssistantConfigForm,
  previousCodex?: SafeConfig['assistants'][string]
): Promise<UpdateAssistantConfigBody> {
  const assistants: Record<string, Record<string, unknown>> = {};
  for (const [providerId, rawModel] of Object.entries(form.models)) {
    const model = rawModel.trim();
    const entry: Record<string, unknown> =
      providerId === 'codex' ? await buildCodexDefaultsUpdate(form, model, previousCodex) : {};
    if (model !== '') entry.model = model;
    if (Object.keys(entry).length > 0) assistants[providerId] = entry;
  }

  const body: UpdateAssistantConfigBody =
    form.assistant === '' ? {} : { assistant: form.assistant };
  if (Object.keys(assistants).length > 0) body.assistants = assistants;
  return body;
}

// ---------------------------------------------------------------------------
// Model tiers.
// ---------------------------------------------------------------------------

export type TierEntry = components['schemas']['TierEntry'];
export type TiersMap = components['schemas']['TiersConfig'];
export { TIER_ORDER, type TierName };

export type UpdateTiersBody = components['schemas']['UpdateTiersBody'];

export function updateTiers(body: UpdateTiersBody): Promise<ConfigResponse> {
  return requestJson('/api/config/tiers', 'patch', { body });
}

/**
 * A selected provider requires a model ID. Default unsets only tiers the editor loaded.
 */
export async function buildTiersUpdate(
  form: TiersForm,
  scope: SettingsScope,
  baseline: TiersMap | undefined
): Promise<UpdateTiersBody> {
  const tiers: UpdateTiersBody['tiers'] = {};
  for (const tier of TIER_ORDER) {
    const row = form[tier];
    const provider = row.provider.trim();
    if (provider === '') {
      if (scope === 'install' || baseline?.[tier] !== undefined) tiers[tier] = null;
      continue;
    }
    const model = row.model.trim();
    if (model === '') throw new Error(`Enter a model ID for the ${tier} tier, or choose Default.`);
    const entry: TierEntry = { provider, model };
    if (row.effort) entry.effort = row.effort;
    tiers[tier] = entry;
  }
  await validateModelEfforts(scope, tiers, baseline ?? {});
  return { tiers };
}

export type SafeConfigAliases = SafeConfig;
export type UpdateAliasesBody = components['schemas']['UpdateAliasesBody'];
export type UpdateUserTiersBody = components['schemas']['UpdateUserTiersBody'];
export type UpdateUserAliasesBody = components['schemas']['UpdateUserAliasesBody'];

/** Install-wide @custom aliases — writes `aliases:` to ~/.archon/config.yaml. */
export function updateAliases(body: UpdateAliasesBody): Promise<ConfigResponse> {
  return requestJson('/api/config/aliases', 'patch', { body });
}

/**
 * The current web user's personal AI prefs (raw per-user layer, not merged
 * with config). Reads 401 when no web identity resolves — panels use that to
 * hide the "Just me" scope.
 */
export type UserAiPrefs = components['schemas']['UserAiPrefs'];
/** What a tiers or aliases write returns: the prefs, and the stored entries it removed. */
export type UpdatedUserAiPrefs = components['schemas']['UpdatedUserAiPrefs'];

export function getUserAiPrefs(): Promise<UserAiPrefs> {
  return requestJson('/api/auth/me/ai-prefs', 'get');
}

export function updateUserTiers(body: UpdateUserTiersBody): Promise<UpdatedUserAiPrefs> {
  return requestJson('/api/auth/me/ai-prefs/tiers', 'patch', { body });
}

export function updateUserAliases(body: UpdateUserAliasesBody): Promise<UpdatedUserAiPrefs> {
  return requestJson('/api/auth/me/ai-prefs/aliases', 'patch', { body });
}

/**
 * Set the per-user default assistant + default chat model. Written atomically
 * by the server: an omitted/null model clears any previous pin, and a model
 * without a provider is rejected (400).
 */
export function updateUserDefault(
  provider: string | null,
  model: string | null
): Promise<UserAiPrefs> {
  return requestJson('/api/auth/me/ai-prefs/default', 'patch', { body: { provider, model } });
}

/** Seed editable alias rows from a saved alias map (sorted by name). */
export function seedAliasRows(map: Record<string, TierEntry> | undefined): AliasRowForm[] {
  return Object.entries(map ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, e]) => ({ name, provider: e.provider, model: e.model, effort: e.effort ?? '' }));
}

/**
 * The server's alias-name rule (`validateAliasName` in @archon/server), run in
 * the form so a bad name never costs a round trip. `scripts/alias-name-parity.test.ts`
 * keeps this copy identical — the web bundle cannot import the server's.
 */
export function aliasNameError(name: string): string | null {
  if ((TIER_ORDER as readonly string[]).includes(name)) {
    return `Alias name '${name}' is reserved (small/medium/large are tier keywords). Use a different name.`;
  }
  if (!name.startsWith('@')) {
    return `Alias name '${name}' must start with '@' (e.g. '@${name}').`;
  }
  return null;
}

/**
 * Validate every row before emitting removals so an
 * incomplete rename cannot delete the original alias. Baseline names absent
 * from the completed rows are sent as `null` for removal or rename.
 */
export async function buildAliasesUpdate(
  rows: AliasRowForm[],
  baseline: SafeConfig['aliases'],
  scope: SettingsScope
): Promise<UpdateAliasesBody> {
  const aliases: UpdateAliasesBody['aliases'] = {};
  for (const [index, row] of rows.entries()) {
    const name = row.name.trim();
    const provider = row.provider.trim();
    const model = row.model.trim();
    if (!name || !provider || !model) {
      throw new Error(`Enter a name, provider, and model ID for alias row ${index + 1}.`);
    }
    const nameError = aliasNameError(name);
    if (nameError !== null) throw new Error(nameError);
    const entry: TierEntry = { provider, model };
    if (row.effort) entry.effort = row.effort;
    aliases[name] = entry;
  }
  await validateModelEfforts(scope, aliases, baseline ?? {});
  for (const name of Object.keys(baseline ?? {})) {
    if (!Object.hasOwn(aliases, name)) aliases[name] = null;
  }
  return { aliases };
}
