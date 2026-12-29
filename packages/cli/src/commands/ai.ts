import { buildTierRows, printTierList } from './ai-tier-output';
import { missingProviderMessage } from '@archon/provider-contract';
/**
 * `archon ai` — the install's named AI credentials AND install-wide model config.
 *
 *   archon ai key set <vendor> --name <n>         Store an API key (masked prompt or piped stdin)
 *   archon ai login <vendor> --name <n>           Store a subscription (claude/codex/copilot) via OAuth
 *   archon ai login anthropic --token --name <n>  Import a Claude Code setup token (prompt or stdin)
 *   archon ai logout <vendor> --name <n>          Remove a stored credential
 *   archon ai tier set|list|unset  Edit small/medium/large tier presets (config, not a credential)
 *   archon ai alias set|list|unset Edit @custom model aliases (config, not a credential)
 *   archon ai default <provider> [<model>]  Set the default assistant + chat model (config, not a credential)
 *
 * Which stored credential the install or a project spends, and the listing, are the operator
 * table's `archon credential use|list`. The CREDENTIAL commands here belong to the install,
 * not to a user, and need no CLI identity. They require the encryption vault, which is
 * available by default on every install (the key is auto-provisioned at
 * ~/.archon/credential-key when TOKEN_ENCRYPTION_KEY is not set — see token-crypto.ts). The
 * CONFIG commands (tier/alias/default) write ~/.archon/config.yaml and are ungated. With
 * `--scope user` they instead write the caller's per-user prefs row (Phase 3) resolved via
 * the CLI identity (ARCHON_USER_ID, else $USER/$USERNAME) — needs no encryption key (prefs
 * aren't secrets).
 *
 * A secret is NEVER taken from argv (it would leak into shell history and the process list).
 * It is read from a masked `@clack/prompts` password input on a TTY, or from piped stdin
 * (`echo $KEY | archon ai key set openrouter --name work`).
 */
import { providerRegistry } from '@archon/providers';
import { text, isCancel, cancel } from '@clack/prompts';
import { readSecret } from './ai-secret';
import { writeJsonLine } from '../utils/stdout';
import { createLogger } from '@archon/paths';
import { getProjectByKey } from '@archon/core/db/codebase-project-key';
import { credentialUseCommand } from '@archon/workflows/credential-switch';
import { projectLabel } from '@archon/workflows/schemas/registered-project';
import {
  listDefaults,
  credentialNameError,
  listConnectableVendors,
  isConnectableVendor,
  normalizeCredentialVendor,
  LEGACY_VENDOR_ALIASES,
  SUBSCRIPTION_PROVIDERS,
  loadConfig,
  getUserAiPrefs,
  isEffortRung,
  type TiersPatch,
  type EffortRung,
  type DroppedUserAiPrefs,
  type UserAiPrefs,
} from '@archon/core';
import { isRegisteredProvider, getProviderInfoList } from '@archon/providers';
import {
  aliasNameError,
  buildAiProfile,
  isTierName as isTierNameStrict,
  validEffortsForProvider,
} from '@archon/workflows/model-validation';
import type { TierName, RawAliasEntry } from '@archon/workflows/model-validation';
import { listProviderAttemptHolders } from '@archon/core/db/provider-attempts';
import { USER_DEFAULT_COVERAGE } from '../help-table/install';
import { findUserByPlatformIdentity } from '@archon/core/db/users';
import { requireCliUserId, resolveCliUser } from '../utils/cli-user';
import { cliWriters } from '../utils/cli-writers';
import type { PlainExit } from '../utils/exit-codes';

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

/** The credential name `--name` gives, or null (with the message printed) when it is missing or not valid. */
function credentialName(name: string | undefined, usage: string): string | null {
  if (name === undefined) {
    console.error(`Usage: ${usage}`);
    console.error('Every stored credential has a name, such as --name work.');
    return null;
  }
  const error = credentialNameError(name);
  if (error) {
    console.error(error);
    return null;
  }
  return name;
}

/** How to make a newly stored credential the one runs spend. */
function useHint(vendor: string, name: string): string {
  return `Runs spend it once it is a default: archon credential use --vendor ${vendor} --name ${name} [--project <id|name|key>]`;
}

export async function aiKeySetCommand(
  provider: string | undefined,
  nameArg: string | undefined
): Promise<PlainExit> {
  const usage = 'archon ai key set <vendor> --name <name>';
  if (!provider) {
    console.error(`Usage: ${usage}`);
    console.error(`Vendors: ${knownProvidersList()}`);
    return 1;
  }
  const vendor = resolveVendorArg(provider);
  if (!isConnectableVendor(vendor)) {
    console.error(`Unknown provider '${provider}'. Known: ${knownProvidersList()}.`);
    return 1;
  }
  const name = credentialName(nameArg, usage);
  if (name === null) return 1;

  const apiKey = await readSecret('API key', vendor);
  if (apiKey === null) return 1; // cancelled or empty (message already printed)

  try {
    const result = await cliWriters.persistProviderApiKey(vendor, name, apiKey);
    console.log(`✓ Stored the ${result.vendor} API key '${result.name}' (encrypted).`);
    console.log(useHint(result.vendor, result.name));
    return 0;
  } catch (err) {
    getLog().error({ err: err as Error, provider }, 'cli.ai_key_set_failed');
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
}

/**
 * `archon ai logout <vendor> --name <n>`: remove a stored credential. A default that names it
 * stays, so the runs it covers refuse rather than fall back; each one is printed.
 */
export async function aiLogoutCommand(
  provider: string | undefined,
  nameArg: string | undefined
): Promise<PlainExit> {
  const usage = 'archon ai logout <vendor> --name <name>';
  if (!provider) {
    console.error(`Usage: ${usage}`);
    return 1;
  }
  // Guard typos consistently with `key set` — a misspelled provider should be a
  // visible error, not a no-op.
  const vendor = resolveVendorArg(provider);
  if (!isConnectableVendor(vendor)) {
    console.error(`Unknown provider '${provider}'. Known: ${knownProvidersList()}.`);
    return 1;
  }
  if (nameArg === undefined) {
    console.error(`Usage: ${usage}`);
    return 1;
  }
  try {
    if (!(await cliWriters.removeCredential(vendor, nameArg))) {
      console.error(`No ${vendor} credential is stored as '${nameArg}'.`);
      return 1;
    }
    console.log(`✓ Removed the ${vendor} credential '${nameArg}'.`);
    const dangling = (await listDefaults()).filter(
      entry => entry.vendor === vendor && entry.name === nameArg
    );
    for (const entry of dangling) {
      const scope = entry.projectKey === null ? 'install' : 'project';
      const where =
        entry.projectKey === null
          ? 'the install'
          : `project ${projectLabel(entry.projectKey, await getProjectByKey(entry.projectKey))}`;
      console.log(
        `  ${where} still names it as its default, so its ${vendor} runs refuse. Set another: ${credentialUseCommand(vendor, scope)}`
      );
    }
    return 0;
  } catch (err) {
    getLog().error({ err: err as Error, provider: vendor }, 'cli.ai_logout_failed');
    console.error(`✗ Failed to remove '${vendor}/${nameArg}': ${(err as Error).message}`);
    return 1;
  }
}

function subscriptionProvidersList(): string {
  return [...SUBSCRIPTION_PROVIDERS].sort().join(', ');
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** The OAuth bridge's owner for a CLI login: the bridge only lets its starter poll it. */
const CLI_LOGIN_OWNER = 'cli';

/**
 * `archon ai login <vendor> --name <n>` — store a subscription (Claude Pro/Max,
 * ChatGPT/Codex, GitHub Copilot) as the named credential, driven in-process through the
 * bridge (Pi's OAuth for claude/copilot; Archon's own PKCE flow for codex, #1924).
 * Manual-code providers (claude/codex) print a URL and prompt for the pasted
 * code or redirect URL; device-code (copilot) prints a user-code and polls. With `--token`,
 * import a Claude Code setup token instead, with no browser login.
 */
export async function aiLoginCommand(
  providerArg: string | undefined,
  options: { name?: string; token?: boolean } = {}
): Promise<PlainExit> {
  const usage = 'archon ai login <vendor> --name <name> [--token]';
  if (!providerArg) {
    console.error(`Usage: ${usage}`);
    console.error(`Subscription providers: ${subscriptionProvidersList()}`);
    return 1;
  }
  const provider = resolveVendorArg(providerArg);
  const name = credentialName(options.name, usage);
  if (name === null) return 1;
  if (options.token) return await importSetupToken(provider, name);
  if (!SUBSCRIPTION_PROVIDERS.has(provider)) {
    console.error(
      `Provider '${providerArg}' does not support subscription login. ` +
        `Subscription providers: ${subscriptionProvidersList()}.`
    );
    return 1;
  }

  try {
    const start = await cliWriters.startProviderOAuth(CLI_LOGIN_OWNER, provider, name);
    if (start.mode === 'device') {
      console.log(
        `\n→ Visit ${start.verificationUri ?? '(pending)'} and enter code: ${start.userCode ?? '(pending)'}`
      );
      console.log('→ Waiting for authorization…');
      return await pollLoginLoop(start.sessionId, provider, name);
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
    return await pollLoginLoop(start.sessionId, provider, name, code.trim());
  } catch (err) {
    getLog().error({ err: err as Error, provider }, 'cli.ai_login_failed');
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
}

/**
 * `archon ai login anthropic --token --name <n>`: import a Claude Code setup token
 * (`claude setup-token`) as the named Anthropic credential, checked with Anthropic first.
 * The flag, not the token's text, says what the secret is.
 */
async function importSetupToken(provider: string, name: string): Promise<PlainExit> {
  if (provider !== 'anthropic') {
    console.error(
      '`--token` imports a Claude Code setup token (`claude setup-token`); only `anthropic` accepts one.'
    );
    return 1;
  }
  const token = await readSecret('setup token', provider);
  if (token === null) return 1;
  try {
    await cliWriters.importSetupToken(name, token);
    console.log(
      `✓ Imported the Claude Code setup token as the anthropic credential '${name}' (encrypted).`
    );
    console.log(useHint('anthropic', name));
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
  provider: string,
  name: string,
  code?: string
): Promise<PlainExit> {
  const MAX_POLLS = 150; // ~5 min at 2s
  // The pasted code is submitted on the first poll only; later polls just check status.
  let pendingCode = code;
  for (let i = 0; i < MAX_POLLS; i++) {
    const res = cliWriters.pollProviderOAuth(sessionId, CLI_LOGIN_OWNER, pendingCode);
    pendingCode = undefined;
    if (res.status === 'connected') {
      console.log(`\n✓ Stored the ${provider} subscription '${name}' (encrypted).`);
      console.log(useHint(provider, name));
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
// These are NOT credentials; the install scope works on every install (solo
// too), mirroring the config routes.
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

/** Name the stored entries a user-scope write removed because they were not valid. */
function reportDropped(column: 'tiers' | 'aliases', dropped: DroppedUserAiPrefs | undefined): void {
  if (!dropped) return;
  console.log(
    dropped.kind === 'all'
      ? `The stored ${column} could not be parsed, so all of them were removed.`
      : `Also removed stored ${column} that were not valid: ${dropped.names.map(name => `'${name}'`).join(', ')}.`
  );
}

/** `archon ai tier set <small|medium|large> <provider> <model> [--effort <e>] [--scope user|install]` */
export async function aiTierSetCommand(
  tier: string | undefined,
  provider: string | undefined,
  model: string | undefined,
  effort: string | undefined,
  scope?: string
): Promise<PlainExit> {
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
  let dropped: DroppedUserAiPrefs | undefined;
  // Outside the try: a missing identity reaches run-cli's error report, not this command's catch.
  const cliId = resolvedScope === 'user' ? requireCliUserId() : undefined;
  try {
    if (cliId !== undefined) {
      const user = await cliWriters.findOrCreateCliUser(cliId);
      dropped = await cliWriters.setUserTiers(user.id, { [tier]: entry });
    } else {
      const tiers: TiersPatch = {};
      tiers[tier] = entry;
      await cliWriters.updateGlobalConfig({ tiers });
    }
    const scopeLabel = resolvedScope === 'user' ? ' (just you)' : '';
    console.log(
      `✓ Set tier '${tier}' → ${provider}/${model}${effort ? ` (effort: ${effort})` : ''}${scopeLabel}.`
    );
    reportDropped('tiers', dropped);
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
): Promise<PlainExit> {
  const resolvedScope = parsePrefsScope(scope);
  if (resolvedScope === null) return 1;
  if (!isTierName(tier)) {
    console.error('Usage: archon ai tier unset <small|medium|large> [--scope user|install]');
    return 1;
  }
  const cliId = resolvedScope === 'user' ? requireCliUserId() : undefined;
  try {
    if (cliId !== undefined) {
      const user = await cliWriters.findOrCreateCliUser(cliId);
      const dropped = await cliWriters.setUserTiers(user.id, { [tier]: null });
      console.log(`✓ Unset your tier '${tier}' (falls back to the install config).`);
      reportDropped('tiers', dropped);
    } else {
      const tiers: TiersPatch = {};
      tiers[tier] = null;
      await cliWriters.updateGlobalConfig({ tiers });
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
 * The CLI user's stored prefs as settings show them, for a listing: `{}` when no user exists
 * for the identity (a read creates none) or the read fails (solo installs just see config).
 */
async function readUserPrefsBestEffort(): Promise<UserAiPrefs> {
  const user = await resolveCliUser(cliId => findUserByPlatformIdentity('cli', cliId));
  if (user.kind === 'unidentified') return {};
  if (user.kind === 'user') {
    try {
      return await getUserAiPrefs(user.userId);
    } catch (err) {
      getLog().warn({ err: err as Error }, 'cli.ai_user_prefs_read_failed');
    }
  }
  // An unresolved lookup was already warned by resolveCliUser.
  // Visible notice so the listing isn't mistaken for "you have no overrides".
  console.error('(could not read your per-user prefs — showing install config only)');
  return {};
}

/** `archon ai tier list [--json]` — show install + per-user scopes and the effective value. */
export async function aiTierListCommand(json?: boolean): Promise<PlainExit> {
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
        defaultAssistant: config.assistant ?? null,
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

/** `archon ai alias set <@name> <provider> <model> [--effort <e>] [--scope user|install]` */
export async function aiAliasSetCommand(
  name: string | undefined,
  provider: string | undefined,
  model: string | undefined,
  effort: string | undefined,
  scope?: string
): Promise<PlainExit> {
  const resolvedScope = parsePrefsScope(scope);
  if (resolvedScope === null) return 1;
  if (!name || !provider || !model) {
    console.error(
      'Usage: archon ai alias set <@name> <provider> <model> [--effort <effort>] [--scope user|install]'
    );
    return 1;
  }
  const nameError = aliasNameError(name);
  if (nameError !== null) {
    console.error(nameError);
    return 1;
  }
  if (!validateEntryInputs(provider, effort)) return 1;
  const entry: RawAliasEntry = { provider, model, ...(effort ? { effort } : {}) };
  let dropped: DroppedUserAiPrefs | undefined;
  const cliId = resolvedScope === 'user' ? requireCliUserId() : undefined;
  try {
    if (cliId !== undefined) {
      const user = await cliWriters.findOrCreateCliUser(cliId);
      dropped = await cliWriters.setUserAliases(user.id, { [name]: entry });
    } else {
      await cliWriters.updateGlobalConfig({ aliases: { [name]: entry } });
    }
    const scopeLabel = resolvedScope === 'user' ? ' (just you)' : '';
    console.log(
      `✓ Set alias '${name}' → ${provider}/${model}${effort ? ` (effort: ${effort})` : ''}${scopeLabel}.`
    );
    reportDropped('aliases', dropped);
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
): Promise<PlainExit> {
  const resolvedScope = parsePrefsScope(scope);
  if (resolvedScope === null) return 1;
  if (!name) {
    console.error('Usage: archon ai alias unset <@name> [--scope user|install]');
    return 1;
  }
  const cliId = resolvedScope === 'user' ? requireCliUserId() : undefined;
  try {
    if (cliId !== undefined) {
      const user = await cliWriters.findOrCreateCliUser(cliId);
      const dropped = await cliWriters.setUserAliases(user.id, { [name]: null });
      console.log(`✓ Unset your alias '${name}'.`);
      reportDropped('aliases', dropped);
    } else {
      await cliWriters.updateGlobalConfig({ aliases: { [name]: null } });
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
export async function aiAliasListCommand(json?: boolean): Promise<PlainExit> {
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
  await cliWriters.updateGlobalConfig({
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
): Promise<PlainExit> {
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
  const cliId = resolvedScope === 'user' ? requireCliUserId() : undefined;
  try {
    if (cliId !== undefined) {
      const user = await cliWriters.findOrCreateCliUser(cliId);
      await cliWriters.setUserDefault(user.id, provider, model ?? null);
      if (model) {
        console.log(`✓ Your chat default set to '${provider}/${model}' (just you).`);
      } else {
        console.log(
          `✓ Your default assistant set to '${provider}' (just you; any model pin cleared).`
        );
      }
      for (const line of USER_DEFAULT_COVERAGE) console.log(`  ${line}`);
    } else {
      await setAndReportInstallDefault(provider, model);
    }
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
 * be proven dead from here, so it stays held until `archon capacity release --attempt <id>`.
 */
export async function aiCapacityListCommand(json?: boolean): Promise<PlainExit> {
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
