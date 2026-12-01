import { buildTierRows, printTierList } from './ai-tier-output';
import { missingProviderMessage } from '@archon/provider-contract';
/**
 * `archon ai` — per-user AI-provider credentials AND install-wide model config.
 *
 *   archon ai key set <provider>   Connect an API key (read from masked prompt or piped stdin)
 *   archon ai list                 List connected providers (metadata only, no secrets)
 *   archon ai logout <provider>    Disconnect a provider
 *   archon ai login <provider>     Connect a subscription (claude/codex/copilot) via OAuth
 *   archon ai login anthropic --token  Store a Claude Code setup token (masked prompt or stdin)
 *   archon ai tier set|list|unset  Edit small/medium/large tier presets (config, not a credential)
 *   archon ai alias set|list|unset Edit @custom model aliases (config, not a credential)
 *   archon ai default <provider> [<model>]  Set the default assistant + chat model (config, not a credential)
 *
 * The CREDENTIAL commands (key/list/logout/login) require the encryption vault,
 * which is now available by default on every install (the key is auto-provisioned
 * at ~/.archon/credential-key when TOKEN_ENCRYPTION_KEY is not set — see
 * token-crypto.ts). The CONFIG commands (tier/alias/default) write
 * ~/.archon/config.yaml and are ungated — they work on every install. With
 * `--scope user` they instead write the caller's per-user prefs row (Phase 3)
 * resolved via the CLI identity — needs no encryption key (prefs aren't secrets)
 * but does need a resolvable ARCHON_USER_ID/$USER.
 *
 * An API key or setup token is NEVER taken from argv (it would leak into shell history and the
 * process list). It is read from a masked `@clack/prompts` password input on a
 * TTY, or from piped stdin (`echo $KEY | archon ai key set openrouter`).
 *
 * CLI identity mirrors `archon auth github`: ARCHON_USER_ID (explicit) else
 * $USER/$USERNAME, resolved to a stable Archon user via the 'cli' platform
 * identity so a connected key attaches to the same user across invocations.
 */
import { providerRegistry } from '@archon/providers';
import { password, text, isCancel, cancel } from '@clack/prompts';
import { writeJsonLine } from '../utils/stdout';
import { createLogger } from '@archon/paths';
import {
  isPerUserProviderKeysEnabled,
  persistProviderApiKey,
  listUserProviderKeys,
  deleteUserProviderKey,
  listConnectableVendors,
  isConnectableVendor,
  normalizeCredentialVendor,
  persistAnthropicSetupToken,
  LEGACY_VENDOR_ALIASES,
  SUBSCRIPTION_PROVIDERS,
  startOAuth,
  pollOAuth,
  loadConfig,
  updateGlobalConfig,
  getUserAiPrefs,
  setUserTiers,
  setUserAliases,
  setUserDefault,
  isEffortRung,
  type TiersPatch,
  type EffortRung,
  type UserAiPrefs,
} from '@archon/core';
import { isRegisteredProvider, getProviderInfoList, getRegistration } from '@archon/providers';
import {
  TIER_NAMES,
  buildAiProfile,
  isTierName as isTierNameStrict,
  validEffortsForProvider,
} from '@archon/workflows/model-validation';
import type { TierName, RawAliasEntry } from '@archon/workflows/model-validation';
import * as userDb from '@archon/core/db/users';
import {
  listProviderAttemptHolders,
  releaseProviderAttemptHolder,
} from '@archon/core/db/provider-attempts';
import { resolveCliUserId } from './auth';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('cli.ai');
  return cachedLog;
}

function knownProvidersList(): string {
  return listConnectableVendors().join(', ');
}

/**
 * Normalize a (possibly legacy agent-keyed) credential id and tell the user
 * when the stored id differs from what they typed (`claude` → `anthropic`).
 */
function resolveVendorArg(provider: string): string {
  const vendor = normalizeCredentialVendor(provider);
  if (provider in LEGACY_VENDOR_ALIASES) {
    console.log(`(Credential ids are vendor-keyed now: '${provider}' → '${vendor}'.)`);
  }
  return vendor;
}

/**
 * Defensive guard for the credential vault. Unreachable in normal use after the
 * auto-key change (the vault is always available — see token-crypto.ts), but kept
 * so a future regression that disables the gate fails loudly rather than silently
 * storing unencryptable secrets.
 */
function ensureEnabled(): boolean {
  if (!isPerUserProviderKeysEnabled()) {
    console.error('Credential vault unavailable. Check that ~/.archon is writable.');
    return false;
  }
  return true;
}

/** Resolve the CLI identity to an Archon user row, or print why we can't. */
async function resolveUser(): Promise<{ id: string } | null> {
  const cliId = resolveCliUserId();
  if (!cliId) {
    console.error('Could not determine your CLI identity. Set ARCHON_USER_ID (or $USER).');
    return null;
  }
  try {
    return await userDb.findOrCreateUserByPlatformIdentity('cli', cliId, cliId);
  } catch (err) {
    getLog().error({ err: err as Error }, 'cli.ai_resolve_user_failed');
    console.error(`✗ Could not resolve your Archon user: ${(err as Error).message}`);
    return null;
  }
}

/**
 * Read a secret from piped stdin (non-TTY) or a masked prompt — never argv.
 * `what` names the secret in messages ("API key", "setup token"). Returns `null`
 * when there is no usable secret (prompt cancelled, or empty stdin — the message
 * is printed here); a non-null result is always non-blank.
 */
async function readSecret(what: string, provider: string): Promise<string | null> {
  if (!process.stdin.isTTY) {
    const piped = (await Bun.stdin.text()).trim();
    if (!piped) {
      console.error(`No ${what} provided on stdin.`);
      return null;
    }
    return piped;
  }
  const entered = await password({
    message: `Paste your ${what} for '${provider}':`,
    validate: v => (v?.trim() ? undefined : `${what} must not be empty.`),
  });
  if (isCancel(entered)) {
    cancel('Cancelled.');
    return null;
  }
  return entered.trim();
}

export async function aiKeySetCommand(provider: string | undefined): Promise<number> {
  if (!ensureEnabled()) return 1;
  if (!provider) {
    console.error('Usage: archon ai key set <provider>');
    console.error(`Providers: ${knownProvidersList()}`);
    return 1;
  }
  const vendor = resolveVendorArg(provider);
  if (!isConnectableVendor(vendor)) {
    console.error(`Unknown provider '${provider}'. Known: ${knownProvidersList()}.`);
    return 1;
  }
  const user = await resolveUser();
  if (!user) return 1;

  const apiKey = await readSecret('API key', vendor);
  if (apiKey === null) return 1; // cancelled or empty (message already printed)

  try {
    const result = await persistProviderApiKey(user.id, vendor, apiKey);
    console.log(
      `✓ Stored an ${result.kind} for '${result.provider}' (encrypted). ` +
        'It will be injected into your runs and chats.'
    );
    return 0;
  } catch (err) {
    getLog().error({ err: err as Error, provider }, 'cli.ai_key_set_failed');
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
}

export async function aiListCommand(): Promise<number> {
  if (!ensureEnabled()) return 1;
  const user = await resolveUser();
  if (!user) return 1;

  try {
    const rows = await listUserProviderKeys(user.id);
    if (rows.length === 0) {
      console.log('No AI provider keys connected. Add one with: archon ai key set <provider>');
      return 0;
    }
    console.log('Connected AI provider credentials:');
    for (const r of rows) {
      const label = r.label ? ` — ${r.label}` : '';
      console.log(`  ${r.provider}  (${r.kind})${label}`);
    }
    return 0;
  } catch (err) {
    getLog().error({ err: err as Error }, 'cli.ai_list_failed');
    console.error(`✗ Failed to list provider keys: ${(err as Error).message}`);
    return 1;
  }
}

export async function aiLogoutCommand(provider: string | undefined): Promise<number> {
  if (!ensureEnabled()) return 1;
  if (!provider) {
    console.error('Usage: archon ai logout <provider>');
    return 1;
  }
  // Guard typos consistently with `key set` — a misspelled provider should be a
  // visible error, not a no-op that prints "✓ Disconnected".
  const vendor = resolveVendorArg(provider);
  if (!isConnectableVendor(vendor)) {
    console.error(`Unknown provider '${provider}'. Known: ${knownProvidersList()}.`);
    return 1;
  }
  const user = await resolveUser();
  if (!user) return 1;

  try {
    await deleteUserProviderKey(user.id, vendor);
    console.log(`✓ Disconnected '${vendor}'.`);
    return 0;
  } catch (err) {
    getLog().error({ err: err as Error, provider: vendor }, 'cli.ai_logout_failed');
    console.error(`✗ Failed to disconnect '${vendor}': ${(err as Error).message}`);
    return 1;
  }
}

function subscriptionProvidersList(): string {
  return [...SUBSCRIPTION_PROVIDERS].sort().join(', ');
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * `archon ai login <provider>` — connect a subscription (Claude Pro/Max,
 * ChatGPT/Codex, GitHub Copilot), driven in-process through the bridge
 * (Pi's OAuth for claude/copilot; Archon's own PKCE flow for codex, #1924).
 * Manual-code providers (claude/codex) print a URL and prompt for the pasted
 * code or redirect URL; device-code (copilot) prints a user-code and polls.
 */
export async function aiLoginCommand(
  providerArg: string | undefined,
  options: { token?: boolean } = {}
): Promise<number> {
  if (!ensureEnabled()) return 1;
  if (!providerArg) {
    console.error('Usage: archon ai login <provider> [--token]');
    console.error(`Subscription providers: ${subscriptionProvidersList()}`);
    return 1;
  }
  const provider = resolveVendorArg(providerArg);
  if (options.token) return await storeSetupToken(provider);
  if (!SUBSCRIPTION_PROVIDERS.has(provider)) {
    console.error(
      `Provider '${providerArg}' does not support subscription login. ` +
        `Subscription providers: ${subscriptionProvidersList()}.`
    );
    return 1;
  }
  const user = await resolveUser();
  if (!user) return 1;

  try {
    const start = await startOAuth(user.id, provider);
    if (start.mode === 'device') {
      console.log(
        `\n→ Visit ${start.verificationUri ?? '(pending)'} and enter code: ${start.userCode ?? '(pending)'}`
      );
      console.log('→ Waiting for authorization…');
      return await pollLoginLoop(start.sessionId, user.id, provider);
    }
    // manual-code (Anthropic / Codex)
    if (start.url) console.log(`\n→ Visit: ${start.url}`);
    console.log(
      '→ Authorize in your browser, then paste the code (or the full redirect URL) back here.'
    );
    const code = await text({
      message: 'Paste the authorization code (or redirect URL):',
      validate: v => (v?.trim() ? undefined : 'Authorization code is required.'),
    });
    if (isCancel(code)) {
      cancel('Cancelled.');
      return 1;
    }
    return await pollLoginLoop(start.sessionId, user.id, provider, code.trim());
  } catch (err) {
    getLog().error({ err: err as Error, provider }, 'cli.ai_login_failed');
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
}

/**
 * `archon ai login anthropic --token` — store a Claude Code setup token
 * (`claude setup-token`) as the CLI user's Claude subscription. The flag, not the
 * token's text, says what the secret is.
 */
async function storeSetupToken(provider: string): Promise<number> {
  if (provider !== 'anthropic') {
    console.error(
      '`--token` stores a Claude Code setup token (`claude setup-token`); only `anthropic` accepts one.'
    );
    return 1;
  }
  const user = await resolveUser();
  if (!user) return 1;
  const token = await readSecret('setup token', provider);
  if (token === null) return 1;
  try {
    await persistAnthropicSetupToken(user.id, token);
    console.log(
      "✓ Stored a Claude Code setup token for 'anthropic' (encrypted). Runs and chats for this Archon user use it."
    );
    return 0;
  } catch (err) {
    getLog().error({ err: err as Error, provider }, 'cli.ai_login_token_failed');
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
}

/** Poll the in-process bridge until the login is connected/failed/timed out. */
async function pollLoginLoop(
  sessionId: string,
  userId: string,
  provider: string,
  code?: string
): Promise<number> {
  const MAX_POLLS = 150; // ~5 min at 2s
  // The pasted code is submitted on the first poll only; later polls just check status.
  let pendingCode = code;
  for (let i = 0; i < MAX_POLLS; i++) {
    const res = pollOAuth(sessionId, userId, pendingCode);
    pendingCode = undefined;
    if (res.status === 'connected') {
      console.log(`\n✓ Connected '${provider}' subscription. Stored encrypted in Archon's DB.`);
      return 0;
    }
    if (res.status === 'error') {
      console.error(`\n✗ ${res.detail ?? 'Subscription login failed.'}`);
      return 1;
    }
    await sleep(2000);
  }
  console.error('\n✗ Subscription login timed out.');
  return 1;
}

// ---------------------------------------------------------------------------
// Model tiers + aliases + default assistant — install-wide config (writes
// config.yaml) OR per-user DB prefs via `--scope user` (Phase 3).
// These are NOT credentials, so there's NO `ensureEnabled` gate; the install
// scope works on every install (solo too), mirroring the ungated config routes.
// The user scope resolves the CLI identity (like `ai key set`) but needs no
// TOKEN_ENCRYPTION_KEY — prefs aren't secrets.
// ---------------------------------------------------------------------------

/** Where a tier/alias/default write should land. */
export type PrefsScope = 'install' | 'user';

function isTierName(v: string | undefined): v is TierName {
  return v !== undefined && isTierNameStrict(v);
}

/** Parse a `--scope` value; prints usage and returns null when invalid. */
export function parsePrefsScope(scope: string | undefined): PrefsScope | null {
  if (scope === undefined || scope === 'install') return 'install';
  if (scope === 'user') return 'user';
  console.error(`Invalid --scope '${scope}'. Use 'install' (default) or 'user'.`);
  return null;
}

function registeredProvidersList(): string {
  return getProviderInfoList()
    .map(p => p.id)
    .join(', ');
}

/** Validate provider + effort for a tier/alias entry; prints and returns false on error. */
function validateEntryInputs(
  provider: string,
  effort: string | undefined
): effort is EffortRung | undefined {
  if (!isRegisteredProvider(provider)) {
    console.error(missingProviderMessage(providerRegistry, provider));
    return false;
  }
  if (effort !== undefined && !isEffortRung(effort)) {
    console.error(`Invalid effort '${effort}'.`);
    return false;
  }
  if (effort !== undefined) {
    const validEfforts = validEffortsForProvider(providerRegistry, provider);
    if (validEfforts === null) {
      console.error(`Provider '${provider}' does not support effort.`);
      return false;
    }
    if (!validEfforts.includes(effort)) {
      console.error(
        `Invalid effort '${effort}' for provider '${provider}'. ` +
          `Valid: ${validEfforts.join(', ')}.`
      );
      return false;
    }
  }
  return true;
}

/** `archon ai tier set <small|medium|large> <provider> <model> [--effort <e>] [--scope user|install]` */
export async function aiTierSetCommand(
  tier: string | undefined,
  provider: string | undefined,
  model: string | undefined,
  effort: string | undefined,
  scope?: string
): Promise<number> {
  const resolvedScope = parsePrefsScope(scope);
  if (resolvedScope === null) return 1;
  if (!isTierName(tier) || !provider || !model) {
    console.error(
      'Usage: archon ai tier set <small|medium|large> <provider> <model> [--effort <effort>] [--scope user|install]'
    );
    return 1;
  }
  if (!validateEntryInputs(provider, effort)) return 1;
  const entry: RawAliasEntry = { provider, model, ...(effort ? { effort } : {}) };
  try {
    if (resolvedScope === 'user') {
      const user = await resolveUser();
      if (!user) return 1;
      await setUserTiers(user.id, { [tier]: entry });
    } else {
      const tiers: TiersPatch = {};
      tiers[tier] = entry;
      await updateGlobalConfig({ tiers });
    }
    const scopeLabel = resolvedScope === 'user' ? ' (just you)' : '';
    console.log(
      `✓ Set tier '${tier}' → ${provider}/${model}${effort ? ` (effort: ${effort})` : ''}${scopeLabel}.`
    );
    return 0;
  } catch (err) {
    getLog().error({ err: err as Error, tier, scope: resolvedScope }, 'cli.ai_tier_set_failed');
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
}

/** `archon ai tier unset <small|medium|large> [--scope user|install]` */
export async function aiTierUnsetCommand(
  tier: string | undefined,
  scope?: string
): Promise<number> {
  const resolvedScope = parsePrefsScope(scope);
  if (resolvedScope === null) return 1;
  if (!isTierName(tier)) {
    console.error('Usage: archon ai tier unset <small|medium|large> [--scope user|install]');
    return 1;
  }
  try {
    if (resolvedScope === 'user') {
      const user = await resolveUser();
      if (!user) return 1;
      await setUserTiers(user.id, { [tier]: null });
      console.log(`✓ Unset your tier '${tier}' (falls back to the install config).`);
    } else {
      const tiers: TiersPatch = {};
      tiers[tier] = null;
      await updateGlobalConfig({ tiers });
      // Only claude and codex ship built-in tier defaults — for any other
      // default provider an unset install tier resolves to nothing, and
      // claiming a fallback here would hide the very state the tier
      // resolution error exists to surface.
      let builtIn: RawAliasEntry | undefined;
      try {
        const config = await loadConfig();
        builtIn = buildAiProfile(config.assistant).aliases[tier];
      } catch (err) {
        getLog().warn({ err: err as Error, tier }, 'cli.ai_tier_unset_default_lookup_failed');
      }
      console.log(
        builtIn
          ? `✓ Unset tier '${tier}' (falls back to the built-in default: ${builtIn.provider}/${builtIn.model}).`
          : `✓ Unset tier '${tier}'. No built-in default exists for your default provider — set one with \`archon ai tier set ${tier} <provider> <model>\` before anything uses this tier.`
      );
    }
    return 0;
  } catch (err) {
    getLog().error({ err: err as Error, tier, scope: resolvedScope }, 'cli.ai_tier_unset_failed');
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
}

/**
 * Best-effort read of the CLI user's prefs for listings — `{}` when no CLI
 * identity resolves or the DB read fails (solo installs just see config).
 */
async function readUserPrefsBestEffort(): Promise<UserAiPrefs> {
  const cliId = resolveCliUserId();
  if (!cliId) return {};
  try {
    const user = await userDb.findOrCreateUserByPlatformIdentity('cli', cliId, cliId);
    return await getUserAiPrefs(user.id);
  } catch (err) {
    getLog().warn({ err: err as Error }, 'cli.ai_user_prefs_read_failed');
    // Visible notice so the listing isn't mistaken for "you have no overrides".
    console.error('(could not read your per-user prefs — showing install config only)');
    return {};
  }
}

/** `archon ai tier list [--json]` — show install + per-user scopes and the effective value. */
export async function aiTierListCommand(json?: boolean): Promise<number> {
  try {
    const config = await loadConfig();
    const configured = config.tiers ?? {};
    const userPrefs = await readUserPrefsBestEffort();
    const userTiers = userPrefs.tiers ?? {};
    const effectiveAssistant = userPrefs.defaultProvider ?? config.assistant;
    // No options → just the built-in tier-defaults for the default provider.
    // Degrade like the route's `tierDefaultsFor` (buildAiProfile ~never throws
    // with no aliases, but a defaults lookup must not fail the whole listing).
    let defaults: Record<string, RawAliasEntry> = {};
    try {
      defaults = buildAiProfile(effectiveAssistant).aliases;
    } catch (err) {
      getLog().warn({ err: err as Error }, 'cli.ai_tier_list_defaults_failed');
    }
    const rows = buildTierRows(configured, userTiers, defaults);

    if (json) {
      await writeJsonLine({
        defaultAssistant: config.assistant,
        userDefaultAssistant: userPrefs.defaultProvider ?? null,
        tiers: rows,
      });
      return 0;
    }

    printTierList(config.assistant, userPrefs.defaultProvider, rows);
    return 0;
  } catch (err) {
    getLog().error({ err: err as Error }, 'cli.ai_tier_list_failed');
    console.error(`✗ Failed to list tiers: ${(err as Error).message}`);
    return 1;
  }
}

/** Validate a custom alias name: must start with '@' and not shadow a tier keyword. */
function validateAliasName(name: string): boolean {
  if ((TIER_NAMES as readonly string[]).includes(name)) {
    console.error(
      `Alias name '${name}' is reserved (small/medium/large are tier keywords). Use a different name.`
    );
    return false;
  }
  if (!name.startsWith('@')) {
    console.error(`Alias name '${name}' must start with '@' (e.g. '@${name}').`);
    return false;
  }
  return true;
}

/** `archon ai alias set <@name> <provider> <model> [--effort <e>] [--scope user|install]` */
export async function aiAliasSetCommand(
  name: string | undefined,
  provider: string | undefined,
  model: string | undefined,
  effort: string | undefined,
  scope?: string
): Promise<number> {
  const resolvedScope = parsePrefsScope(scope);
  if (resolvedScope === null) return 1;
  if (!name || !provider || !model) {
    console.error(
      'Usage: archon ai alias set <@name> <provider> <model> [--effort <effort>] [--scope user|install]'
    );
    return 1;
  }
  if (!validateAliasName(name)) return 1;
  if (!validateEntryInputs(provider, effort)) return 1;
  const entry: RawAliasEntry = { provider, model, ...(effort ? { effort } : {}) };
  try {
    if (resolvedScope === 'user') {
      const user = await resolveUser();
      if (!user) return 1;
      await setUserAliases(user.id, { [name]: entry });
    } else {
      await updateGlobalConfig({ aliases: { [name]: entry } });
    }
    const scopeLabel = resolvedScope === 'user' ? ' (just you)' : '';
    console.log(
      `✓ Set alias '${name}' → ${provider}/${model}${effort ? ` (effort: ${effort})` : ''}${scopeLabel}.`
    );
    return 0;
  } catch (err) {
    getLog().error({ err: err as Error, name, scope: resolvedScope }, 'cli.ai_alias_set_failed');
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
}

/** `archon ai alias unset <@name> [--scope user|install]` */
export async function aiAliasUnsetCommand(
  name: string | undefined,
  scope?: string
): Promise<number> {
  const resolvedScope = parsePrefsScope(scope);
  if (resolvedScope === null) return 1;
  if (!name) {
    console.error('Usage: archon ai alias unset <@name> [--scope user|install]');
    return 1;
  }
  try {
    if (resolvedScope === 'user') {
      const user = await resolveUser();
      if (!user) return 1;
      await setUserAliases(user.id, { [name]: null });
      console.log(`✓ Unset your alias '${name}'.`);
    } else {
      await updateGlobalConfig({ aliases: { [name]: null } });
      console.log(`✓ Unset alias '${name}'.`);
    }
    return 0;
  } catch (err) {
    getLog().error({ err: err as Error, name, scope: resolvedScope }, 'cli.ai_alias_unset_failed');
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
}

/** `archon ai alias list [--json]` — install (merged repo>global) + per-user aliases. */
export async function aiAliasListCommand(json?: boolean): Promise<number> {
  try {
    const config = await loadConfig();
    const installAliases = config.aliases ?? {};
    const userPrefs = await readUserPrefsBestEffort();
    const userAliases = userPrefs.aliases ?? {};
    const names = [
      ...new Set([...Object.keys(installAliases), ...Object.keys(userAliases)]),
    ].sort();
    const rows = names.map(name => ({
      name,
      install: installAliases[name] ?? null,
      user: userAliases[name] ?? null,
      effective: userAliases[name] ?? installAliases[name] ?? null,
    }));

    if (json) {
      await writeJsonLine({ aliases: rows });
      return 0;
    }

    if (rows.length === 0) {
      console.log(
        'No @custom aliases configured. Add one with: archon ai alias set <@name> <provider> <model>'
      );
      return 0;
    }
    console.log('Model aliases:');
    for (const r of rows) {
      const e = r.effective;
      if (!e) continue;
      const eff = e.effort ? ` (effort: ${e.effort})` : '';
      const scopeLabel = r.user ? ' [just you]' : '';
      console.log(`  ${r.name.padEnd(12)} ${e.provider}/${e.model}${eff}${scopeLabel}`);
    }
    return 0;
  } catch (err) {
    getLog().error({ err: err as Error }, 'cli.ai_alias_list_failed');
    console.error(`✗ Failed to list aliases: ${(err as Error).message}`);
    return 1;
  }
}

/**
 * Install-scope atomic default write (#1998/#2082): `defaultAssistant` and,
 * when a model is given, `assistants.<provider>.model` land in
 * ~/.archon/config.yaml together. Shared by `archon ai default --scope
 * install` and the setup wizard's default-chat-model step (#1999) so the
 * "provider + model must land together" invariant has exactly one home —
 * a model pin must never ride a different provider. Omitting the model
 * leaves `assistants.<provider>.model` untouched (it predates this command
 * and also drives workflow defaults). Caller validates the provider.
 */
export async function setInstallDefault(provider: string, model?: string): Promise<void> {
  await updateGlobalConfig({
    defaultAssistant: provider,
    ...(model ? { assistants: { [provider]: { model } } } : {}),
  });
}

/**
 * `archon ai default <provider> [<model>] [--scope user|install]` — set the
 * default assistant, optionally with a default CHAT model (#1998).
 *
 * User scope writes provider + model ATOMICALLY to the per-user prefs row:
 * omitting the model clears any previous pin (a pin is only meaningful for the
 * provider it was set with). Install scope writes via setInstallDefault above.
 */
export async function aiDefaultCommand(
  provider: string | undefined,
  model: string | undefined,
  scope?: string
): Promise<number> {
  const resolvedScope = parsePrefsScope(scope);
  if (resolvedScope === null) return 1;
  if (!provider) {
    console.error('Usage: archon ai default <provider> [<model>] [--scope user|install]');
    console.error(`Providers: ${registeredProvidersList()}`);
    return 1;
  }
  if (!isRegisteredProvider(provider)) {
    console.error(missingProviderMessage(providerRegistry, provider));
    return 1;
  }
  try {
    if (resolvedScope === 'user') {
      const user = await resolveUser();
      if (!user) return 1;
      await setUserDefault(user.id, provider, model ?? null);
      if (model) {
        console.log(`✓ Your chat default set to '${provider}/${model}' (just you).`);
      } else {
        console.log(
          `✓ Your default assistant set to '${provider}' (just you; any model pin cleared).`
        );
      }
    } else {
      await setAndReportInstallDefault(provider, model);
    }
    const notice = getRegistration(provider).deprecationNotice;
    if (notice) console.log(`! ${notice}`);
    return 0;
  } catch (err) {
    getLog().error(
      { err: err as Error, provider, model, scope: resolvedScope },
      'cli.ai_default_failed'
    );
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
}

/**
 * List provider-attempt slot holders. A holder whose owner is on another host cannot
 * be proven dead from here, so it stays held until `ai capacity release`.
 */
export async function aiCapacityListCommand(json?: boolean): Promise<number> {
  const holders = await listProviderAttemptHolders();
  if (json) {
    await writeJsonLine({ holders });
    return 0;
  }
  if (holders.length === 0) {
    console.log('No provider attempts hold capacity.');
    return 0;
  }
  console.log('Provider attempts holding capacity:');
  for (const h of holders) {
    const owner = h.owner
      ? `${h.owner.host} pid ${String(h.owner.pid)} (${h.ownerOnThisHost ? 'this host' : 'another host'})`
      : h.invalidOwner;
    console.log(`  ${h.provider.padEnd(10)} ${h.attemptId}  ${owner} since ${h.acquiredAt}`);
  }
  return 0;
}

/** Explicitly release one holder whose owner process the operator has verified is gone. */
export async function aiCapacityReleaseCommand(attemptId: string | undefined): Promise<number> {
  if (!attemptId) {
    console.error('Usage: archon ai capacity release <attempt-id>');
    return 1;
  }
  const outcome = await releaseProviderAttemptHolder(attemptId);
  switch (outcome) {
    case 'released':
      console.log(`Released provider attempt ${attemptId}.`);
      return 0;
    case 'not_found':
      console.error(`No provider attempt ${attemptId} holds capacity.`);
      return 1;
    case 'owner_running':
      console.error(
        `Provider attempt ${attemptId} belongs to a process still running on this host; it was not released.`
      );
      return 1;
  }
}

async function setAndReportInstallDefault(
  provider: string,
  model: string | undefined
): Promise<void> {
  await setInstallDefault(provider, model);
  if (model) {
    console.log(`✓ Default assistant set to '${provider}' with default model '${model}'.`);
  } else {
    console.log(`✓ Default assistant set to '${provider}'.`);
  }
}
