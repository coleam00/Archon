import { validatedModelPatch } from './providers';
import type {
  AssistantConfigForm,
  SettingsScope,
  TierRowForm,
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

/** Preserve an untouched ID exactly, including whitespace in older saved settings. */
function editedId(input: string, saved: string | undefined): string {
  return input === saved ? saved : input.trim();
}

function expectedCodexDefaults(previous: SafeConfig['assistants'][string] | undefined) {
  return {
    model: typeof previous?.model === 'string' ? previous.model : null,
    modelReasoningEffort:
      typeof previous?.modelReasoningEffort === 'string' ? previous.modelReasoningEffort : null,
  };
}

async function buildCodexDefaultsUpdate(
  form: AssistantConfigForm,
  effectiveModel: string,
  previous?: SafeConfig['assistants'][string]
): Promise<Record<string, unknown>> {
  const expected = expectedCodexDefaults(previous);
  const saved = {
    provider: 'codex',
    model: expected.model ?? '',
    effort: expected.modelReasoningEffort ?? undefined,
  };
  const effort = form.modelReasoningEffort || undefined;
  await validatedModelPatch(
    'install',
    { codex: { ...saved, model: effectiveModel, effort } },
    { codex: saved }
  );
  const entry: Record<string, unknown> = {};
  if (effort !== saved.effort) entry.modelReasoningEffort = effort ?? null;
  if (form.webSearchMode !== '' && form.webSearchMode !== previous?.webSearchMode)
    entry.webSearchMode = form.webSearchMode;
  return entry;
}

/** A blank model preserves the stored ID. An explicit null clears the Codex effort. */
export async function buildAssistantUpdate(
  form: AssistantConfigForm,
  previous?: Pick<SafeConfig, 'assistant' | 'assistants'>
): Promise<UpdateAssistantConfigBody> {
  const assistants: Record<string, Record<string, unknown>> = {};
  for (const [providerId, rawModel] of Object.entries(form.models)) {
    const saved = previous?.assistants[providerId];
    const savedModel = typeof saved?.model === 'string' ? saved.model : '';
    const model = editedId(rawModel, savedModel) || savedModel;
    const entry: Record<string, unknown> =
      providerId === 'codex' ? await buildCodexDefaultsUpdate(form, model, saved) : {};
    if (model !== savedModel) entry.model = model;
    if (Object.keys(entry).length > 0) assistants[providerId] = entry;
  }

  const body: UpdateAssistantConfigBody = {};
  if (form.assistant && form.assistant !== previous?.assistant) body.assistant = form.assistant;
  if (Object.keys(assistants).length > 0) body.assistants = assistants;
  const codex = assistants.codex;
  // Validation depends on the other half of the pair even when only one field is written.
  if (codex?.model !== undefined || codex?.modelReasoningEffort !== undefined) {
    body.expectedCodex = expectedCodexDefaults(previous?.assistants.codex);
  }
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

function bindingEntry(row: TierRowForm, saved: TierEntry | undefined): TierEntry {
  const effort = row.effort || undefined;
  const model = editedId(row.model, saved?.model);
  if (saved && row.provider === saved.provider && model === saved.model && effort === saved.effort)
    return saved;
  return {
    provider: row.provider.trim(),
    model: model.trim() === '' ? '' : model,
    ...(effort && { effort }),
  };
}

/** Omit untouched tiers; choosing Default removes an existing override. */
export async function buildTiersUpdate(
  form: TiersForm,
  scope: SettingsScope,
  baseline: TiersMap | undefined
): Promise<UpdateTiersBody> {
  const entries: TiersMap = {};
  for (const tier of TIER_ORDER) {
    const row = form[tier];
    if (row.provider === '') continue;
    const entry = bindingEntry(row, baseline?.[tier]);
    if (!entry.provider)
      throw new Error(`Choose a provider for the ${tier} tier, or choose Default.`);
    if (!entry.model) throw new Error(`Enter a model ID for the ${tier} tier, or choose Default.`);
    entries[tier] = entry;
  }
  const tiers = await validatedModelPatch(scope, entries, baseline ?? {});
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
  const entries: Record<string, TierEntry> = {};
  for (const [index, row] of rows.entries()) {
    const name = baseline && Object.hasOwn(baseline, row.name) ? row.name : row.name.trim();
    const entry = bindingEntry(row, baseline?.[name]);
    if (!name || !entry.provider || !entry.model) {
      throw new Error(`Enter a name, provider, and model ID for alias row ${index + 1}.`);
    }
    const nameError = aliasNameError(name);
    if (nameError !== null) throw new Error(nameError);
    entries[name] = entry;
  }
  const aliases = await validatedModelPatch(scope, entries, baseline ?? {});
  return { aliases };
}
