// Validators for config file content. Each refuses a value Archon cannot honour by
// throwing InvalidConfigError, naming the file and the key.
import { deprecatedQuotaPolicyWarning } from '@archon/workflows/schemas/run-config';
import {
  getRegistration,
  InvalidProviderRunConfigError,
  isRegisteredProvider,
  processScopedProviderSettings,
} from '@archon/providers';
import {
  rawAliasesConfigSchema,
  rawTiersConfigSchema,
} from '@archon/workflows/schemas/model-binding';
import { validateWorktreeConfig } from '@archon/isolation';
import { createLogger } from '@archon/paths';
import {
  attentionNoticeRoutesSchema,
  itemTrackerConfigSchema,
  platformStreamingSchema,
  retentionConfigSchema,
  workflowContinuationConfigSchema,
} from './config-types';
import {
  providerCapsOf,
  providerConcurrencySchema,
  unknownProvidersDetail,
} from './provider-concurrency';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('config');
  return cachedLog;
}

/**
 * A config value the validators refuse. `updateGlobalConfig` throws it before
 * writing, which is how the settings API tells a refused value (the caller's to
 * fix) from a server fault. `summary` names the refused key without the
 * server's filesystem path, so it is safe to return to a web client; `message`
 * adds the path for logs and the CLI.
 */
export class InvalidConfigError extends Error {
  readonly summary: string;

  constructor(label: string, configPath: string, detail: string, options?: ErrorOptions) {
    super(`${label} in '${configPath}': ${detail}`, options);
    this.name = 'InvalidConfigError';
    this.summary = `${label}: ${detail}`;
  }
}

/** Which config file a parse failure is in, without its path. */
export type ConfigFileLabel = 'Global config' | 'Project config';

/**
 * A config file that is not valid YAML or whose top level is not a map. Like
 * `InvalidConfigError`, `summary` leaves out the server's filesystem path; its
 * label says which file it is.
 */
export class ConfigParseError extends Error {
  readonly summary: string;

  constructor(label: ConfigFileLabel, configPath: string, detail: string, options?: ErrorOptions) {
    super(`'${configPath}' ${detail}`, options);
    this.name = 'ConfigParseError';
    this.summary = `${label} ${detail}`;
  }
}

export function validateWorkflowContinuationConfig(parsed: unknown, configPath: string): void {
  if (typeof parsed !== 'object' || parsed === null || !('workflows' in parsed)) return;
  const config = parsed as { workflows?: unknown };
  if (config.workflows === undefined) return;
  const result = workflowContinuationConfigSchema.safeParse(config.workflows);
  if (!result.success) {
    const issues = result.error.issues
      .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new InvalidConfigError('Invalid workflows config', configPath, issues);
  }
  const warning = deprecatedQuotaPolicyWarning(result.data);
  if (warning !== undefined) {
    getLog().warn({ configPath, warning }, 'config.workflows_quota_keys_deprecated');
  }
  config.workflows = result.data;
}

export function isConfigRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate `assistants.<provider>` through that provider's own strict install-scope
 * parser — the scope the contract gives both global and repository defaults, so a
 * provider whose install and run schemas differ keeps accepting what it always did.
 *
 * A setting the provider would drop must refuse to load, because the run
 * reports it as the value the node ran at (#2582). Values are checked, not rewritten — narrowing
 * stays with the defensive parsers at the execution boundary.
 *
 * Entries for unregistered providers pass through untouched. There is no owner
 * to validate them and their current handling is to be ignored, not rejected.
 */
export function validateAssistantDefaults(parsed: unknown, configPath: string): void {
  if (!isConfigRecord(parsed)) return;
  const { assistants } = parsed;
  // A key written with nothing under it parses to null, which YAML gives no way
  // to tell from the key being absent. Both mean "no defaults here".
  if (assistants === undefined || assistants === null) return;
  const label = 'Invalid assistants config';
  if (!isConfigRecord(assistants)) {
    throw new InvalidConfigError(
      label,
      configPath,
      "'assistants' must be a map of provider settings."
    );
  }
  for (const [provider, defaults] of Object.entries(assistants)) {
    if (defaults === undefined || defaults === null) continue;
    if (!isRegisteredProvider(provider)) continue;
    validateProviderDefaults(provider, defaults, configPath);
  }
}

function validateProviderDefaults(provider: string, defaults: unknown, configPath: string): void {
  const label = 'Invalid assistants config';
  if (!isConfigRecord(defaults)) {
    throw new InvalidConfigError(label, configPath, `'assistants.${provider}' must be an object.`);
  }
  try {
    getRegistration(provider).parseConfig(defaults, 'install');
  } catch (error) {
    if (!(error instanceof InvalidProviderRunConfigError)) throw error;
    const suffix = error.fieldPath ? `.${error.fieldPath}` : '';
    throw new InvalidConfigError(
      label,
      configPath,
      `'assistants.${provider}${suffix}': ${error.message}.`
    );
  }
}

/**
 * Repository `assistants.<provider>` defaults: install-scope acceptance for every
 * provider, plus a refusal of any setting the provider itself declares process-scoped,
 * which a repository layer cannot honour. The refusal runs first: a process-scoped key
 * can never work in a repository layer, so it names the global file whatever its value,
 * instead of an invalid-value error that sends the operator to fix a value no value can
 * satisfy.
 */
export function validateRepositoryAssistantDefaults(parsed: unknown, configPath: string): void {
  refuseProcessScopedSettings(parsed, configPath);
  validateAssistantDefaults(parsed, configPath);
}

/**
 * Refuse every process-scoped `assistants.<provider>` setting in a repository layer. The
 * check reads the provider's descriptor rather than the registry, so a host without the
 * provider's executable refuses the setting instead of loading a config it would later
 * fail on.
 */
function refuseProcessScopedSettings(parsed: unknown, configPath: string): void {
  if (!isConfigRecord(parsed)) return;
  const { assistants } = parsed;
  if (!isConfigRecord(assistants)) return;
  for (const [provider, defaults] of Object.entries(assistants)) {
    if (isConfigRecord(defaults)) refuseProviderProcessSettings(provider, defaults, configPath);
  }
}

/** One provider's process-scoped keys in a repository layer, each refused with its reason. */
function refuseProviderProcessSettings(
  provider: string,
  defaults: Record<string, unknown>,
  configPath: string
): void {
  for (const [key, reason] of processScopedProviderSettings(provider)) {
    if (!Object.hasOwn(defaults, key)) continue;
    throw new InvalidConfigError(
      'Invalid assistants config',
      configPath,
      `'assistants.${provider}.${key}': ${reason}.`
    );
  }
}

export function validateModelBindingConfig(parsed: unknown, configPath: string): void {
  if (typeof parsed !== 'object' || parsed === null) return;
  const config = parsed as Record<string, unknown>;
  for (const [field, schema] of [
    ['tiers', rawTiersConfigSchema],
    ['aliases', rawAliasesConfigSchema],
  ] as const) {
    if (config[field] === undefined) continue;
    const result = schema.safeParse(config[field]);
    if (!result.success) {
      const issues = result.error.issues
        .map(issue => `${field}.${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ');
      throw new InvalidConfigError('Invalid model binding config', configPath, issues);
    }
    config[field] = result.data;
  }
}

export function validateStreamingConfig(parsed: unknown, configPath: string): void {
  if (!isConfigRecord(parsed) || parsed.streaming === undefined) return;
  const result = platformStreamingSchema.safeParse(parsed.streaming);
  if (!result.success) {
    const issues = result.error.issues
      .map(issue => `streaming.${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new InvalidConfigError('Invalid streaming config', configPath, issues);
  }
  parsed.streaming = result.data;
}

export function validateAttentionNoticesConfig(parsed: unknown, configPath: string): void {
  if (!isConfigRecord(parsed) || parsed.attentionNotices === undefined) return;
  const result = attentionNoticeRoutesSchema.safeParse(parsed.attentionNotices);
  if (!result.success) {
    const issues = result.error.issues
      .map(issue => `attentionNotices.${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new InvalidConfigError('Invalid attentionNotices config', configPath, issues);
  }
  parsed.attentionNotices = result.data;
}

export function validateItemTrackerConfig(parsed: unknown, configPath: string): void {
  if (!isConfigRecord(parsed) || parsed.itemTracker === undefined) return;
  const result = itemTrackerConfigSchema.safeParse(parsed.itemTracker);
  if (!result.success) {
    const issues = result.error.issues
      .map(issue => `itemTracker.${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new InvalidConfigError('Invalid itemTracker config', configPath, issues);
  }
  parsed.itemTracker = result.data;
}

/** `retention.days`: a positive whole number of days, or `false` for off. */
export function validateRetentionConfig(parsed: unknown, configPath: string): void {
  if (!isConfigRecord(parsed) || parsed.retention == null) return;
  const result = retentionConfigSchema.safeParse(parsed.retention);
  if (!result.success) {
    throw new InvalidConfigError(
      'Invalid retention config',
      configPath,
      "'retention' takes only 'days': a positive whole number of days, or false to turn retention off."
    );
  }
  parsed.retention = result.data;
}

export function validateConversationConcurrencyConfig(parsed: unknown, configPath: string): void {
  if (!isConfigRecord(parsed) || parsed.concurrency == null) return;
  if (!isConfigRecord(parsed.concurrency)) {
    throw new InvalidConfigError(
      'Invalid concurrency config',
      configPath,
      "'concurrency' must be an object."
    );
  }
  const limit = parsed.concurrency.maxConversations;
  if (limit === undefined) return;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0) {
    throw new InvalidConfigError(
      'Invalid concurrency config',
      configPath,
      "'concurrency.maxConversations' must be a finite positive integer."
    );
  }
}

/**
 * Provider caps by the rules provider admission reads them with. Only a settings write runs
 * this: admission already refuses provider attempts over a bad cap, and refusing at load would
 * break every config read (chat, CLI, server) over one cap typo.
 */
export function validateProviderConcurrencyConfig(parsed: unknown, configPath: string): void {
  const result = providerConcurrencySchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new InvalidConfigError('Invalid concurrency config', configPath, issues);
  }
  const { unknownKeys } = providerCapsOf(result.data);
  if (unknownKeys.length > 0) {
    throw new InvalidConfigError(
      'Invalid concurrency config',
      configPath,
      unknownProvidersDetail(unknownKeys)
    );
  }
}

/**
 * The blocks both the global config loader and a settings write validate. Assistant
 * defaults are validated separately, after them.
 */
export function validateGlobalConfigBlocks(parsed: unknown, configPath: string): void {
  validateWorkflowContinuationConfig(parsed, configPath);
  validateModelBindingConfig(parsed, configPath);
  validateStreamingConfig(parsed, configPath);
  validateAttentionNoticesConfig(parsed, configPath);
  validateItemTrackerConfig(parsed, configPath);
  validateRetentionConfig(parsed, configPath);
  validateConversationConcurrencyConfig(parsed, configPath);
  validateGlobalWorktreeConfig(parsed, configPath);
}

/** The global `worktree` block carries `linkFiles` only; other keys stay repo-scoped. */
function validateGlobalWorktreeConfig(parsed: unknown, configPath: string): void {
  if (!isConfigRecord(parsed) || parsed.worktree == null) return;
  if (!isConfigRecord(parsed.worktree)) {
    throw new InvalidConfigError(
      'Invalid worktree config',
      configPath,
      "'worktree' must be an object."
    );
  }
  try {
    validateWorktreeConfig({ linkFiles: parsed.worktree.linkFiles as string[] | undefined });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new InvalidConfigError('Invalid worktree config', configPath, detail, { cause: error });
  }
}
