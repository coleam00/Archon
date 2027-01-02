// How the config layers combine: defaults, then global, then repo, then environment.
import { tellOperator } from '@archon/paths/operator-warning';
import {
  knownMissingProviderMessage,
  missingProviderMessage,
  UnknownProviderError,
} from '@archon/provider-contract';
import { providerRegistry, getRegisteredProviders, isRegisteredProvider } from '@archon/providers';
import {
  DEFAULT_STALL_MESSAGE_LIMIT,
  DEFAULT_TOOL_CALL_ATTENTION_MS,
} from '@archon/workflows/schemas/run-config';
import { createLogger, getArchonConfigPath } from '@archon/paths';
import { getRegisteredPlatformPolicies } from '../platforms/registry';
import { DEFAULT_BOT_NAME } from '../utils/github-mention';
import type { ConfigWarning } from './config-file';
import { concurrencyConfigSchema } from './config-schema';
import { InvalidConfigError } from './config-validation';
import type {
  AssistantDefaults,
  AssistantDefaultsConfig,
  GlobalConfig,
  MergedConfig,
  RawAliasesConfig,
  RawTiersConfig,
  RepoConfig,
} from './config-types';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('config');
  return cachedLog;
}

/** The host registers providers before loading configuration. */
function getRegisteredProviderNames(): string[] {
  return getRegisteredProviders().map(p => p.id);
}

/**
 * Why a config key's provider is refused. Only a provider ID Archon itself knows (maintained,
 * or removed, with how to bring it back) is named; any other value is not repeated,
 * since an arbitrary config value can be a pasted secret.
 */
function unregisteredProviderDetail(key: string, value: string): string {
  const known = knownMissingProviderMessage(providerRegistry, value);
  if (known) return `${key}: ${known}`;
  const registered = getRegisteredProviderNames();
  return `${key}: expected a registered provider (${
    registered.length > 0 ? registered.join(', ') : 'none registered'
  }); add one with \`archon provider add\``;
}

/**
 * Shallow-merge alias maps. Last-write-wins per key, intentional — repo wins
 * over global, global wins over (currently absent) built-in alias defaults.
 * Reserved-name validation lives in `buildAiProfile()` (model-validation.ts),
 * not here — config-loader is a data-merge layer, not a resolver.
 */
function mergeAliases(
  base: RawAliasesConfig | undefined,
  overrides: RawAliasesConfig | undefined
): RawAliasesConfig | undefined {
  if (!base && !overrides) return undefined;
  return { ...base, ...overrides };
}

/**
 * Shallow-merge tier maps. Last-write-wins per tier: repo wins over global.
 * Tier-name and entry validation lives in `buildAiProfile()`.
 */
function mergeTiers(
  base: RawTiersConfig | undefined,
  overrides: RawTiersConfig | undefined
): RawTiersConfig | undefined {
  if (!base && !overrides) return undefined;
  return { ...base, ...overrides };
}

export function mergeAssistantDefaults(
  base: AssistantDefaults,
  overrides?: AssistantDefaultsConfig
): AssistantDefaults {
  // Deep-copy every provider slot present in base. No per-provider listing —
  // adding a new community provider must not require editing this function.
  const merged: AssistantDefaults = { ...base };
  for (const [providerId, providerDefaults] of Object.entries(base)) {
    if (providerDefaults && typeof providerDefaults === 'object') {
      merged[providerId] = { ...providerDefaults };
    }
  }

  if (!overrides) return merged;

  for (const [providerId, providerDefaults] of Object.entries(overrides)) {
    if (!providerDefaults || typeof providerDefaults !== 'object') continue;
    merged[providerId] = {
      ...(merged[providerId] ?? {}),
      ...providerDefaults,
    };
  }

  return merged;
}

/**
 * Get default configuration
 */
export function getDefaults(): MergedConfig {
  const providers = getRegisteredProviders();
  const registeredAssistants: AssistantDefaults = { claude: {}, codex: {} };
  for (const provider of providers) {
    if (!(provider.id in registeredAssistants)) {
      registeredAssistants[provider.id] = {};
    }
  }

  const streaming: MergedConfig['streaming'] = {};
  for (const policy of getRegisteredPlatformPolicies()) {
    if (policy.streaming) streaming[policy.id] = policy.streaming.defaultMode;
  }

  return {
    botName: DEFAULT_BOT_NAME,
    assistant: providers.length === 1 ? providers[0].id : undefined,
    assistants: registeredAssistants,
    projectBindings: [],
    streaming,
    attentionNotices: [],
    concurrency: {
      maxConversations: 10,
    },
    workflows: {
      toolCallAttentionMs: DEFAULT_TOOL_CALL_ATTENTION_MS,
      stallMessageLimit: DEFAULT_STALL_MESSAGE_LIMIT,
      autoResumeOnQuotaReset: true,
    },
    commands: {
      folder: undefined,
    },
    defaults: {
      loadDefaultCommands: true,
      loadDefaultWorkflows: true,
    },
  };
}

/**
 * Apply environment variable overrides
 */
export function applyEnvOverrides(
  config: MergedConfig,
  globalConfig?: GlobalConfig,
  repoConfig?: RepoConfig
): MergedConfig {
  // Bot name override
  const envBotName = process.env.BOT_DISPLAY_NAME;
  if (envBotName) {
    config.botName = envBotName;
  }

  const envAssistant = process.env.DEFAULT_AI_ASSISTANT;
  if (envAssistant && envAssistant.length > 0) {
    applyEnvAssistant(config, envAssistant, globalConfig, repoConfig);
  }

  for (const policy of getRegisteredPlatformPolicies()) {
    if (!policy.streaming) continue;
    const mode = process.env[policy.streaming.envVar];
    if (mode === 'stream' || mode === 'batch') config.streaming[policy.id] = mode;
  }

  // Held to the same schema field as `concurrency.maxConversations` in config.yaml.
  // Number(), not parseInt: `5abc` and `2.5` must be refused, not truncated. Only an absent
  // variable is unset; an empty assignment is a value, and Number('') is 0, which is refused.
  const maxConcurrent = process.env.MAX_CONCURRENT_CONVERSATIONS;
  if (maxConcurrent !== undefined) {
    const result = concurrencyConfigSchema.shape.maxConversations
      .unwrap()
      .safeParse(Number(maxConcurrent));
    if (!result.success) {
      const reason = result.error.issues.map(issue => issue.message).join('; ');
      throw new InvalidConfigError(
        'Invalid MAX_CONCURRENT_CONVERSATIONS',
        'environment',
        `MAX_CONCURRENT_CONVERSATIONS='${maxConcurrent}': ${reason}`
      );
    }
    config.concurrency.maxConversations = result.data;
  }

  return config;
}

/**
 * The install's own default assistant: `defaultAssistant` in ~/.archon/config.yaml, then
 * DEFAULT_AI_ASSISTANT in `env`. It decides which of the two is in use, for the loader and for
 * `archon setup`, and does not check that the provider is registered.
 */
export function installDefaultAssistant(
  globalConfig: GlobalConfig | undefined,
  env: NodeJS.ProcessEnv
): string | undefined {
  return globalConfig?.defaultAssistant || env.DEFAULT_AI_ASSISTANT || undefined;
}

/**
 * DEFAULT_AI_ASSISTANT is a fallback default: only applies when no config file
 * has explicitly set the assistant. An explicit save via the Web UI (or a repo
 * .archon/config.yaml) takes precedence over the env var.
 */
function applyEnvAssistant(
  config: MergedConfig,
  envAssistant: string,
  globalConfig?: GlobalConfig,
  repoConfig?: RepoConfig
): void {
  const envInUse =
    !repoConfig?.assistant && installDefaultAssistant(globalConfig, process.env) === envAssistant;
  if (envInUse) {
    if (isRegisteredProvider(envAssistant)) {
      config.assistant = envAssistant;
    } else {
      throw new UnknownProviderError(
        envAssistant,
        getRegisteredProviderNames(),
        `DEFAULT_AI_ASSISTANT='${envAssistant}': ${missingProviderMessage(providerRegistry, envAssistant)}`
      );
    }
  } else if (!isRegisteredProvider(envAssistant)) {
    // Config file takes precedence, but warn that the env var value is unknown —
    // a typo here would go undetected if we don't surface it.
    getLog().warn(
      { envAssistant, available: getRegisteredProviderNames() },
      'config.env_assistant_unknown_ignored'
    );
    tellOperator(
      `DEFAULT_AI_ASSISTANT='${envAssistant}' names no installed provider and is ignored; the config file sets the assistant.`
    );
  }
}

/**
 * The platforms in `global.streaming` that declare no streaming setting. A platform that is
 * not registered is left alone: its plugin may be added later, or run from `chat.plugins`,
 * which only the server starts.
 */
function platformsWithoutStreaming(global: GlobalConfig): string[] {
  const configured = global.streaming;
  if (!configured) return [];
  return getRegisteredPlatformPolicies()
    .filter(policy => !policy.streaming && Object.hasOwn(configured, policy.id))
    .map(policy => policy.id);
}

/** A warning for each `streaming` entry that `mergeGlobalConfig` leaves out. */
export function unusedStreamingWarnings(global: GlobalConfig): ConfigWarning[] {
  return platformsWithoutStreaming(global).map(id => ({
    key: `streaming.${id}`,
    kind: 'no-streaming',
  }));
}

/**
 * Merge global config into defaults
 */
export function mergeGlobalConfig(defaults: MergedConfig, global: GlobalConfig): MergedConfig {
  const result: MergedConfig = {
    ...defaults,
    assistants: mergeAssistantDefaults(defaults.assistants),
  };

  // Bot name preference
  if (global.botName) {
    result.botName = global.botName;
  }

  // Assistant preference — validate against registry
  if (global.defaultAssistant) {
    if (isRegisteredProvider(global.defaultAssistant)) {
      result.assistant = global.defaultAssistant;
    } else {
      throw new InvalidConfigError(
        'Invalid defaultAssistant',
        getArchonConfigPath(),
        unregisteredProviderDetail('defaultAssistant', global.defaultAssistant)
      );
    }
  }

  result.assistants = mergeAssistantDefaults(result.assistants, global.assistants);

  result.aliases = mergeAliases(result.aliases, global.aliases);
  result.tiers = mergeTiers(result.tiers, global.tiers);

  if (global.streaming) {
    result.streaming = { ...result.streaming, ...global.streaming };
    for (const id of platformsWithoutStreaming(global)) delete result.streaming[id];
  }

  if (global.attentionNotices) result.attentionNotices = global.attentionNotices;
  if (global.itemTracker) result.itemTracker = global.itemTracker;

  // Concurrency preferences
  if (global.concurrency?.maxConversations) {
    result.concurrency.maxConversations = global.concurrency.maxConversations;
  }

  if (global.workflows) {
    result.workflows = { ...result.workflows, ...global.workflows };
  }

  // Container backend defaults (folder projects)
  if (global.container) {
    result.container = { ...global.container };
  }

  return result;
}

/**
 * Merge repo config into merged config
 */
export function mergeRepoConfig(merged: MergedConfig, repo: RepoConfig): MergedConfig {
  const result: MergedConfig = {
    ...merged,
    assistants: mergeAssistantDefaults(merged.assistants),
  };

  // Assistant override (repo-level takes precedence) — validate against registry
  if (repo.assistant) {
    if (isRegisteredProvider(repo.assistant)) {
      result.assistant = repo.assistant;
    } else {
      throw new InvalidConfigError(
        'Invalid assistant',
        '.archon/config.yaml',
        unregisteredProviderDetail('assistant', repo.assistant)
      );
    }
  }

  result.assistants = mergeAssistantDefaults(result.assistants, repo.assistants);

  result.aliases = mergeAliases(result.aliases, repo.aliases);
  result.tiers = mergeTiers(result.tiers, repo.tiers);
  result.projectBindings = Object.keys({ ...repo.tiers, ...repo.aliases });

  if (repo.workflows) {
    result.workflows = { ...result.workflows, ...repo.workflows };
  }

  mergeRepoProjectSettings(result, repo);
  mergeRepoWorktreeSettings(result, repo);

  // Container backend settings — repo overrides global per-field.
  if (repo.container) {
    result.container = {
      ...result.container,
      ...Object.fromEntries(
        Object.entries(repo.container).filter(([, value]) => value !== undefined)
      ),
    };
  }
  return result;
}

/** Commands, default-loading and per-project env vars from repo config. */
function mergeRepoProjectSettings(result: MergedConfig, repo: RepoConfig): void {
  if (repo.commands?.folder !== undefined) result.commands = { folder: repo.commands.folder };

  // Defaults config
  if (repo.defaults) {
    result.defaults = {
      ...result.defaults,
      loadDefaultCommands: repo.defaults.loadDefaultCommands ?? result.defaults.loadDefaultCommands,
      loadDefaultWorkflows:
        repo.defaults.loadDefaultWorkflows ?? result.defaults.loadDefaultWorkflows,
    };
  }

  // Propagate per-project env vars from repo config
  if (repo.env) {
    result.envVars = { ...result.envVars, ...repo.env };
  }
}

/** Base branch, remote and docs path from the repo's worktree and docs settings. */
function mergeRepoWorktreeSettings(result: MergedConfig, repo: RepoConfig): void {
  // Propagate base branch for $BASE_BRANCH substitution in workflow commands
  if (repo.worktree?.baseBranch) result.baseBranch = repo.worktree.baseBranch;

  // Pass remote to callers for git fetch/push operations
  if (repo.worktree?.remote) result.remote = repo.worktree.remote;

  // Propagate docs path for $DOCS_DIR substitution in workflow commands
  if (repo.docs?.path !== undefined) {
    const trimmed = repo.docs.path.trim();
    if (trimmed) {
      result.docsPath = trimmed;
    } else {
      getLog().warn({ key: 'docs.path' }, 'config.docs_path_whitespace_ignored');
      tellOperator("The config's docs.path is blank and is ignored.");
    }
  }
}
