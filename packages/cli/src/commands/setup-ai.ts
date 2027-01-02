/**
 * The AI step of `archon setup`: selecting and installing maintained
 * providers, collecting their auth, and choosing the default assistant, its
 * chat model and its model tiers.
 */
import { confirm, isCancel, log, multiselect, note, select, text } from '@clack/prompts';
import { registerProvider, providerRegistry } from '@archon/providers';
import { MAINTAINED_PROVIDER_IDS, isMaintainedProvider } from '@archon/provider-contract';
import {
  TIER_DOCS_URL,
  TIER_NAMES,
  TIER_SETTINGS_PATH,
  buildAiProfile,
  tierSetupInstructions,
} from '@archon/workflows/model-validation';
import {
  getArchonConfigPath,
  getArchonEnvPath,
  BUNDLED_IS_BINARY,
  BUNDLED_VERSION,
  getPluginsPath,
} from '@archon/paths';
import { loadUserEnv } from '@archon/paths/env-loader';
import { logConfigWarnings, readConfigFileAtSync } from '@archon/core/config/config-file';
import { installDefaultAssistant, type GlobalConfig } from '@archon/core/config';
import { loadMergedConfig } from '@archon/core/doctor/check';
import { checkProviderDiagnostics } from '@archon/core/doctor/providers';
import type { CheckResult } from '@archon/core/doctor/report';
import { diagnosisFor, inspectWorkflowSelection } from '@archon/core/doctor/workflow-providers';
import { readInstallUserAiPrefs } from '../utils/install-user-ai-prefs';
import { setInstallDefault } from './ai';
import { defaultChatModelOptions } from './setup-model-options';
import { providerCommand } from './provider';
import {
  cancelSetup,
  getLog,
  type CodexTokens,
  type SetupConfig,
  type SetupOptions,
} from './setup-shared';
import {
  collectClaudeAuth,
  collectClaudeBinaryPath,
  collectCodexAuth,
  collectPiConfig,
  loadInstallConfigOrStop,
} from './setup-provider-auth';

/** Sentinel select values for the default-chat-model prompt. Prefixed with
 *  `__` so they can never collide with a real model id. */
const KEEP_MODEL = '__keep__';
const CUSTOM_MODEL = '__custom__';

/**
 * `~/.archon/config.yaml` read through the config file schema, for setup hints. A file
 * that does not load is reported and shows no saved value; the hint never blocks setup.
 */
export function readInstallConfig(configPath: string): GlobalConfig | undefined {
  try {
    const read = readConfigFileAtSync(configPath, 'global');
    if (read) logConfigWarnings(configPath, 'global', read.warnings);
    return read?.config;
  } catch (error) {
    log.warning(
      `Could not load ${configPath} (${(error as Error).message}), so setup shows no saved value from it.`
    );
    return undefined;
  }
}

/**
 * The install-scope default chat model (`assistants.<provider>.model` in
 * ~/.archon/config.yaml), so a setup re-run surfaces the current value (#1999).
 */
export function readInstallDefaultModel(
  provider: string,
  configPath: string = getArchonConfigPath()
): string | undefined {
  const model = readInstallConfig(configPath)?.assistants?.[provider]?.model;
  if (typeof model !== 'string') return undefined;
  const trimmed = model.trim();
  // 'inherit' means "no explicit model" in assistant config — treat as unset.
  return trimmed.length > 0 && trimmed !== 'inherit' ? trimmed : undefined;
}

/**
 * Whether ~/.archon/config.yaml has a non-empty `tiers:` block, so a setup re-run on an
 * install that already configured tiers does not warn that tiers are missing.
 */
export function readInstallTiersConfigured(configPath: string = getArchonConfigPath()): boolean {
  return Object.keys(readInstallConfig(configPath)?.tiers ?? {}).length > 0;
}

/**
 * Model-tier step for the chosen default assistant. Built-in tier defaults
 * exist for claude and codex only, and accepting them intentionally writes
 * NOTHING to config.yaml: the built-ins stay implicit so upstream default
 * bumps reach this install on upgrade instead of freezing at setup time.
 * Providers without built-ins get a pointer, not a wizard — `archon ai tier
 * set` and the console AI Settings panel own tier editing.
 */
export async function confirmModelTiers(provider: string): Promise<void> {
  if (readInstallTiersConfigured()) {
    log.info('Model tiers already configured — inspect them with `archon ai tier list`.');
    return;
  }

  let aliases: ReturnType<typeof buildAiProfile>['aliases'] = {};
  try {
    aliases = buildAiProfile(provider).aliases;
  } catch {
    // buildAiProfile is throw-averse; an odd provider lands in the no-defaults branch.
  }
  const rows = TIER_NAMES.flatMap(tier => {
    const preset = aliases[tier];
    return preset ? [`${tier} -> ${preset.provider}/${preset.model}`] : [];
  });

  if (rows.length === TIER_NAMES.length) {
    const useDefaults = await confirm({
      message: `Use the built-in model tiers for ${provider}? (${rows.join(', ')})`,
      initialValue: true,
    });
    if (isCancel(useDefaults)) cancelSetup();
    if (!useDefaults) {
      note(
        'Set your own tiers with `archon ai tier set <tier> <provider> <model>`\n' +
          `or in the console Settings page (${TIER_SETTINGS_PATH} -> Model Tiers).\nDocs: ${TIER_DOCS_URL}`,
        'Model tiers'
      );
    }
    return;
  }

  log.warning(
    `No built-in model tiers exist for provider '${provider}'. Set at least one tier:\n` +
      "  - chat uses the 'large' tier, conversation titles the 'small' tier, bundled workflows all three\n" +
      '  - a tier that is not set falls back to the nearest one that is, so one tier is enough\n' +
      '  - until one is set, chat, titles and bundled workflows fail\n' +
      'A default model chosen for the provider does not stand in for a tier.\n' +
      tierSetupInstructions('<tier>', provider)
  );
}

/**
 * Build the select options for the default-chat-model step: keep-current/skip
 * first (so plain Enter is the happy path), curated suggestions next, and a
 * free-text escape last.
 */
export function buildDefaultModelChoices(
  provider: string,
  currentModel: string | undefined
): { value: string; label: string; hint?: string }[] {
  const curated = defaultChatModelOptions(provider);
  return [
    {
      value: KEEP_MODEL,
      label: currentModel ? `Keep current (${currentModel})` : 'Keep SDK default',
      ...(currentModel ? {} : { hint: 'set one later with `archon ai default`' }),
    },
    ...curated.map(o => ({ value: o.value, label: o.value, ...(o.hint ? { hint: o.hint } : {}) })),
    { value: CUSTOM_MODEL, label: 'Other…', hint: 'type a model id' },
  ];
}

/**
 * Optional, skippable default-chat-model prompt for the chosen default
 * assistant (#1999). Returns the chosen model string, or undefined when the
 * user keeps the current/SDK default. Free-text escape for anything the
 * curated shortlist misses.
 */
async function collectDefaultChatModel(provider: string): Promise<string | undefined> {
  const currentModel = readInstallDefaultModel(provider);

  const choice = await select({
    message: `Default chat model for ${provider}? (Enter to keep ${currentModel ?? 'the SDK default'})`,
    options: buildDefaultModelChoices(provider, currentModel),
  });

  if (isCancel(choice)) cancelSetup();

  if (choice === KEEP_MODEL) return undefined;

  if (choice === CUSTOM_MODEL) {
    const typed = await text({
      message: `Model id for ${provider}:`,
      placeholder: provider === 'codex' ? 'gpt-6.1-sol' : 'claude-sonnet-5-6',
    });
    if (isCancel(typed)) cancelSetup();
    // clack's text() is typed as string but resolves undefined on an empty
    // submit — guard like the docs-path prompt does. Empty input = same as
    // keeping the default (guide, never gate).
    const trimmed = typeof typed === 'string' ? typed.trim() : '';
    return trimmed.length > 0 ? trimmed : undefined;
  }

  return choice;
}

/**
 * Write the wizard's default assistant (+ optional chat model) to
 * ~/.archon/config.yaml via the SAME install-scope path as
 * `archon ai default <provider> [<model>]` — setInstallDefault writes
 * `defaultAssistant` unconditionally and `assistants.<p>.model` only when a
 * model was chosen, so the pair stays atomic (#1998/#1999). Writing the
 * assistant even when the model is skipped matters: the .env
 * DEFAULT_AI_ASSISTANT is fallback-only (applyEnvOverrides in @archon/core),
 * so a stale config.yaml defaultAssistant from an earlier `archon ai default`
 * would otherwise silently override the default this run settled on.
 *
 * With no provider selected there is no default to write, so the saved one stays. Non-fatal
 * on failure: the env write has already succeeded, so warn and log instead of
 * aborting setup. Returns true when the config was written.
 *
 * The `write` parameter keeps config writes testable without module mocks.
 */
export async function writeInstallDefaults(
  ai: SetupConfig['ai'],
  write: (provider: string, model?: string) => Promise<void> = setInstallDefault
): Promise<boolean> {
  if (ai.defaultAssistant === undefined) return false;
  try {
    await write(ai.defaultAssistant, ai.defaultModel);
    return true;
  } catch (err) {
    // Non-fatal: the user can run `archon ai default <provider> [<model>]`
    // later. Surface, don't swallow.
    const e = err as NodeJS.ErrnoException;
    const code = e.code ? ` (${e.code})` : '';
    log.warning(`Could not write default assistant config: ${e.message}${code}`);
    getLog().warn({ err: e }, 'setup.default_assistant_config_write_failed');
    return false;
  }
}

async function installSetupProviders(ids: readonly string[]): Promise<void> {
  if (!BUNDLED_IS_BINARY) return;
  const pluginsDir = getPluginsPath();
  const result = await providerCommand('add', ids, {
    pluginsDir,
    archonVersion: BUNDLED_VERSION,
  });
  if (result !== 0)
    throw new Error(
      `Provider installation failed. Run: archon provider add <${MAINTAINED_PROVIDER_IDS.join('|')}>`
    );
  const { loadProviderPlugins } = await import('@archon/core/providers/load-provider-plugins');
  for (const registration of await loadProviderPlugins(pluginsDir, { maintained: 'installed' })) {
    if (!providerRegistry.get(registration.id)) registerProvider(registration);
  }
}

export async function selectSetupProviders(
  providers: readonly string[] | undefined,
  install: (ids: readonly string[]) => Promise<void>,
  ask: () => Promise<string[] | symbol> = () =>
    multiselect({
      message: 'Which AI provider(s) should Archon add?',
      options: MAINTAINED_PROVIDER_IDS.map(id => ({
        value: id,
        label: providerRegistry.get(id)?.displayName ?? id,
      })),
      required: false,
    })
): Promise<string[]> {
  const selection = providers ?? (await ask());
  if (isCancel(selection)) cancelSetup();
  if (typeof selection === 'symbol') throw new Error('Invalid provider selection');
  const ids = [...new Set(selection)];
  for (const id of ids) {
    if (!isMaintainedProvider(id)) {
      throw new Error(
        `Unknown maintained provider '${id}'. Choose: ${MAINTAINED_PROVIDER_IDS.join(', ')}`
      );
    }
  }
  if (ids.length === 0) {
    log.warning(
      `No providers selected. Run: archon provider add <${MAINTAINED_PROVIDER_IDS.join('|')}>`
    );
  } else {
    await install(ids);
  }
  return ids;
}

/**
 * Ask which providers to add, install their plugins, and collect each one's authentication
 * and the default assistant, which stays the saved one unless the operator picks another.
 * Installing plugins is the only write; env and config values are returned for the caller to
 * save.
 */
export async function collectAIConfig(
  options: Pick<SetupOptions, 'providers' | 'repoPath' | 'inheritedEnv'>,
  install: (ids: readonly string[]) => Promise<void> = installSetupProviders,
  diagnose: (id: string) => Promise<CheckResult[]> = diagnoseWithSelectedModels(options.repoPath)
): Promise<SetupConfig['ai']> {
  const selectedProviders = await selectSetupProviders(options.providers, install);
  // Before the credential questions, because a config.yaml that does not load stops setup.
  const savedDefault =
    selectedProviders.length > 0
      ? await savedInstallDefault(options.inheritedEnv ?? process.env)
      : undefined;
  await reportProviderDiagnostics(selectedProviders, diagnose);
  const hasClaude = selectedProviders.includes('claude');
  const hasCodex = selectedProviders.includes('codex');
  const hasPi = selectedProviders.includes('pi');

  let claudeAuthType: 'global' | 'apiKey' | 'oauthToken' | undefined;
  let claudeApiKey: string | undefined;
  let claudeOauthToken: string | undefined;
  let claudeBinaryPath: string | undefined;
  let codexTokens: CodexTokens | undefined;
  let piModel: string | undefined;
  let piApiKey: string | undefined;
  let piApiKeyEnvVar: string | undefined;
  let piApiKeyEnvVars: readonly string[] | undefined;
  let piLogin: boolean | undefined;

  // Collect Claude auth if selected
  if (hasClaude) {
    const claudeAuth = await collectClaudeAuth();
    claudeAuthType = claudeAuth.authType;
    claudeApiKey = claudeAuth.apiKey;
    claudeOauthToken = claudeAuth.oauthToken;
    claudeBinaryPath = await collectClaudeBinaryPath();
  }

  // Collect Codex auth if selected
  if (hasCodex) {
    const tokens = await collectCodexAuth();
    codexTokens = tokens ?? undefined;
  }

  if (hasPi) {
    const piConfig = await collectPiConfig();
    piModel = piConfig.model;
    piApiKey = piConfig.apiKey;
    piApiKeyEnvVar = piConfig.apiKeyEnvVar;
    piApiKeyEnvVars = piConfig.apiKeyEnvVars;
    piLogin = piConfig.piLogin;
  }

  const defaultAssistant = await selectDefaultAssistant(selectedProviders, savedDefault);

  // Optional, skippable default-chat-model step for the default assistant
  // (#1999). Pi's model was already chosen in collectPiConfig, so when Pi is the
  // default it is saved with the default, as `archon ai default pi <model>` does. A kept
  // default that was not selected in this run keeps its saved model without a question.
  let defaultModel: string | undefined;
  if (defaultAssistant === 'pi') {
    defaultModel = piModel;
  } else if (defaultAssistant !== undefined && selectedProviders.includes(defaultAssistant)) {
    defaultModel = await collectDefaultChatModel(defaultAssistant);
  }

  return {
    claude: hasClaude,
    claudeAuthType,
    claudeApiKey,
    claudeOauthToken,
    ...(claudeBinaryPath !== undefined ? { claudeBinaryPath } : {}),
    codex: hasCodex,
    codexTokens,
    pi: hasPi,
    piModel,
    piApiKey,
    piApiKeyEnvVar,
    piApiKeyEnvVars,
    piLogin,
    defaultAssistant,
    ...(defaultModel !== undefined ? { defaultModel } : {}),
  };
}

/**
 * Diagnoses a provider in the setup target `repoPath` with the models doctor would there: the
 * ones its selection pass resolves for that provider from the existing config, so a Pi model
 * set only on a tier is checked, and the same label when selection could not read something.
 * The selection is resolved once, on the first provider diagnosed.
 */
export function diagnoseWithSelectedModels(
  repoPath: string
): (id: string) => Promise<CheckResult[]> {
  let selection: ReturnType<typeof inspectWorkflowSelection> | undefined;
  return async id => {
    selection ??= inspectWorkflowSelection(repoPath, readInstallUserAiPrefs);
    return checkProviderDiagnostics(id, {
      ...diagnosisFor((await selection).selection, id),
      load: () => loadMergedConfig(repoPath),
    });
  };
}

async function reportProviderDiagnostics(
  providers: readonly string[],
  diagnose: (id: string) => Promise<CheckResult[]>
): Promise<void> {
  for (const id of providers) {
    for (const check of await diagnose(id)) {
      const message = `${check.label}: ${check.message}`;
      if (check.status === 'fail' || check.status === 'warn') log.warning(message);
      else log.info(message);
    }
  }
}

/**
 * The default assistant saved for the install before this run, by the config and env loaders'
 * own rules. `process.env` and the merged config are not used because both can carry the project's
 * own default, and the merged config also falls back to the only registered provider.
 */
async function savedInstallDefault(inheritedEnv: NodeJS.ProcessEnv): Promise<string | undefined> {
  const installConfig = await loadInstallConfigOrStop();
  const installEnv = { ...inheritedEnv };
  loadUserEnv(getArchonEnvPath(), installEnv);
  return installDefaultAssistant(installConfig, installEnv);
}

/**
 * The candidates are the saved default and the selected providers. The operator is asked only
 * when there is more than one, with the saved default preselected.
 */
async function selectDefaultAssistant(
  selectedProviders: readonly string[],
  saved: string | undefined
): Promise<string | undefined> {
  if (selectedProviders.length === 0) return undefined;
  const candidates = [...new Set([...(saved ? [saved] : []), ...selectedProviders])];
  if (candidates.length === 1) return candidates[0];

  const choice = await select({
    message: 'Which should be the default AI assistant?',
    options: candidates.map(id => {
      const registration = providerRegistry.get(id);
      return {
        value: id,
        label: registration?.displayName ?? id,
        ...(id === saved
          ? { hint: registration ? 'current default' : 'current default, not installed' }
          : {}),
      };
    }),
    initialValue: saved,
  });
  if (isCancel(choice)) cancelSetup();
  return choice;
}
