// Validators for config file content. Each refuses a value Archon cannot honour by
// throwing InvalidConfigError, naming the file and the key.
import {
  getRegistration,
  InvalidProviderRunConfigError,
  isRegisteredProvider,
  processScopedProviderSettings,
} from '@archon/providers';
import type { GlobalConfig } from './config-types';
import { providerCapsOf, unknownProvidersDetail } from './provider-concurrency';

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

/**
 * Provider caps that name no registered provider. The file schema checks each cap's value at
 * load; whether a provider is registered is host state, so only admission and a settings
 * write check it.
 */
export function validateProviderConcurrencyConfig(config: GlobalConfig, configPath: string): void {
  const { unknownKeys } = providerCapsOf(config, configPath);
  if (unknownKeys.length > 0) {
    throw new InvalidConfigError(
      'Invalid concurrency config',
      configPath,
      unknownProvidersDetail(unknownKeys)
    );
  }
}
