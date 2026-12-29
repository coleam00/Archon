import { z } from 'zod';
import type { IAgentProvider } from './agent-provider';
import type { ProviderCapabilities } from './capabilities';
import type { SkillDiscovery } from './skills';

export const MAINTAINED_PROVIDER_IDS = ['claude', 'codex', 'pi'] as const;

export function isMaintainedProvider(id: string): id is (typeof MAINTAINED_PROVIDER_IDS)[number] {
  return MAINTAINED_PROVIDER_IDS.some(provider => provider === id);
}

/**
 * Providers that shipped bundled and were removed (#4641). A registered provider with
 * the same id, such as a community plugin, wins: this message is reached only when
 * nothing registered the id.
 */
const REMOVED_PROVIDER_IDS: readonly string[] = ['copilot', 'opencode'];

/** Why a provider cannot be used. The message names each fix, and `fixes` holds them as values. */
export interface ProviderProblem {
  message: string;
  /** Empty when Archon knows no way to get the provider. */
  fixes: readonly string[];
}

function unknownProvider(id: string, registered: readonly string[]): ProviderProblem {
  if (isMaintainedProvider(id)) {
    const fix = `archon provider add ${id}`;
    return { message: `Provider '${id}' is not installed. Add it with: ${fix}`, fixes: [fix] };
  }
  if (REMOVED_PROVIDER_IDS.includes(id)) {
    const fix =
      `install a community provider plugin that registers '${id}' (archon plugin add owner/repo), ` +
      'or build one: https://archon.diy/contributing/adding-a-community-provider/';
    return {
      message:
        `Provider '${id}' was removed from Archon. To keep using it, ${fix}. ` +
        `Available: ${registered.join(', ')}`,
      fixes: [fix],
    };
  }
  return {
    message: `Unknown provider: '${id}'. Available: ${registered.join(', ')}`,
    fixes: [],
  };
}

export function missingProviderMessage(registry: ProviderRegistry, id: string): string {
  return missingProvider(registry, id).message;
}

export function missingProvider(registry: ProviderRegistry, id: string): ProviderProblem {
  return (
    registry.unavailable?.(id) ??
    unknownProvider(
      id,
      registry.list().map(provider => provider.id)
    )
  );
}

/**
 * How to get a provider Archon knows by ID (maintained, removed, or reported unavailable by
 * the registry) back; undefined for any other ID. Config diagnostics use this so they never
 * repeat an arbitrary configured value.
 */
export function knownMissingProvider(
  registry: ProviderRegistry,
  id: string
): ProviderProblem | undefined {
  const unavailable = registry.unavailable?.(id);
  if (unavailable) return unavailable;
  if (isMaintainedProvider(id) || REMOVED_PROVIDER_IDS.includes(id)) {
    return unknownProvider(
      id,
      registry.list().map(provider => provider.id)
    );
  }
  return undefined;
}

export const NO_DEFAULT_PROVIDER_MESSAGE =
  "No default provider: set 'defaultAssistant' in ~/.archon/config.yaml or run archon setup";

/** The commands that set a default provider; setup also asks for its credential. */
export const DEFAULT_PROVIDER_COMMANDS = ['archon ai default <provider>', 'archon setup'] as const;

/** The command that installs any maintained provider. */
export const PROVIDER_INSTALL_COMMAND = `archon provider add <${MAINTAINED_PROVIDER_IDS.join('|')}>`;

export function noDefaultProviderMessage(registry: ProviderRegistry): string {
  return registry.list().length === 0
    ? `No providers installed. Run: ${PROVIDER_INSTALL_COMMAND}`
    : NO_DEFAULT_PROVIDER_MESSAGE;
}

/**
 * The codes a refusal for want of a provider answers: none installed at all, or none set as
 * the default. {@link NoDefaultProviderError} carries which one applies, so a start refused in
 * preparation stores it and an API refusal answers it beside its message. Every reader branches
 * on the code, never on the error's text.
 */
export const NO_DEFAULT_PROVIDER_REFUSALS = [
  'no_default_provider',
  'no_provider_installed',
] as const;
export type NoDefaultProviderRefusal = (typeof NO_DEFAULT_PROVIDER_REFUSALS)[number];

export class NoDefaultProviderError extends Error {
  /**
   * True when the registry it was raised with holds no provider, so the fix is an install
   * rather than a default. False without a registry: the pure resolvers raise it that way and
   * preflight raises it again with one.
   */
  readonly noneInstalled: boolean;
  /** Which of {@link NO_DEFAULT_PROVIDER_REFUSALS} this refusal is. */
  readonly code: NoDefaultProviderRefusal;
  readonly fixes: readonly string[];

  constructor(registry?: ProviderRegistry) {
    super(registry ? noDefaultProviderMessage(registry) : NO_DEFAULT_PROVIDER_MESSAGE);
    this.name = 'NoDefaultProviderError';
    this.noneInstalled = registry !== undefined && registry.list().length === 0;
    this.code = this.noneInstalled ? 'no_provider_installed' : 'no_default_provider';
    this.fixes = this.noneInstalled ? [PROVIDER_INSTALL_COMMAND] : DEFAULT_PROVIDER_COMMANDS;
  }
}

export function providerVersionMismatch(
  id: string,
  installed: string,
  current: string
): ProviderProblem {
  const fix = `archon provider add ${id}`;
  return {
    message: `Provider '${id}' is installed at ${installed} but this CLI is ${current}. Run: ${fix}`,
    fixes: [fix],
  };
}

/** Generic per-provider defaults bag used by config surfaces and UI. */
export type ProviderDefaults = Record<string, unknown>;

/**
 * `install` validates global/repository defaults; `run` validates a per-run layer.
 * `snapshot` projects JSON-compatible run defaults without credentials or
 * provider-native and process-owned settings. Providers own which settings have
 * run-lifetime meaning.
 */
export type ProviderConfigScope = 'install' | 'run' | 'snapshot';

/** Validate, normalize, and project defaults according to their owning scope. */
export type ProviderConfigParser = (
  raw: ProviderDefaults,
  scope: ProviderConfigScope
) => ProviderDefaults;

/** Provider-keyed defaults map. Built-ins may refine individual entries. */
export type ProviderDefaultsMap = Record<string, ProviderDefaults>;

/**
 * How a credential of a given vendor can be connected / detected.
 *  - `api_key`      — a pasteable bearer string, stored encrypted per user.
 *  - `subscription` — an OAuth login (Claude Pro/Max, GitHub Copilot, ChatGPT).
 *  - `ambient`      — cloud credential chains detected from the environment
 *    (AWS for Bedrock, gcloud ADC for Vertex). Never stored, status-only.
 *
 * Exported as a const tuple so API schemas can derive `z.enum(CREDENTIAL_KINDS)`
 * instead of re-listing the literals.
 */
export const CREDENTIAL_KINDS = ['api_key', 'subscription', 'ambient'] as const;

export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

/**
 * One upstream-vendor credential an agent provider can consume. `vendor` is the
 * canonical credential id (e.g. 'anthropic', 'openrouter', 'github-copilot') —
 * deliberately NOT the agent provider id: one credential can serve multiple
 * agents (an 'anthropic' key powers Claude Code and Pi's anthropic backend).
 * Delivery (vendor → env vars / files) is owned by
 * @archon/core/credentials — this spec is only the consumption matrix and the
 * install env names the agent itself reads.
 */
export const credentialSpecSchema = z.object({
  vendor: z.string().min(1),
  displayName: z.string().min(1),
  // Zod needs the explicit length check to emit minItems for a tuple with rest.
  kinds: z
    .tuple([z.enum(CREDENTIAL_KINDS)])
    .rest(z.enum(CREDENTIAL_KINDS))
    .check(z.minLength(1)),
  /**
   * Env var names the agent reads for this vendor. Any one present in the server's
   * environment authenticates the agent; readiness checks exactly these names.
   */
  envVars: z.array(z.string().min(1)).optional(),
});
export type CredentialSpec = z.infer<typeof credentialSpecSchema>;

/**
 * Whether `env` holds a non-blank value under a name the spec declares its agent reads.
 * Every surface that reports install-env credentials asks this, so a provider's env
 * names live only on its spec. Reads presence only; the value never leaves `env`.
 */
export function hasInstallCredentialEnv(
  spec: Pick<CredentialSpec, 'envVars'>,
  env: Readonly<Record<string, string | undefined>>
): boolean {
  return (spec.envVars ?? []).some(name => Boolean(env[name]?.trim()));
}

/**
 * An agent's credential catalog. `static` lists the vendors up front
 * (Claude/Codex/Pi); `dynamic` means the set is only knowable at runtime, so
 * the agent resolves its own credentials and Archon stores none for it.
 */
export type ProviderCredentialCatalog =
  | {
      kind: 'static';
      specs: CredentialSpec[];
      vendorFor(model: string | undefined): string | undefined;
    }
  | { kind: 'dynamic'; vendorFor(model: string | undefined): undefined };

/** How a user's stored credential was connected: a pasted key, or a subscription login. */
export const STORED_CREDENTIAL_KINDS = ['api_key', 'oauth'] as const;

export type StoredCredentialKind = (typeof STORED_CREDENTIAL_KINDS)[number];

const CONSUMED_KIND: Record<StoredCredentialKind, CredentialKind> = {
  api_key: 'api_key',
  oauth: 'subscription',
};

/**
 * Whether a provider can use a stored `vendor` credential connected as `kind`. A dynamic
 * catalog declares no vendors, so it consumes no stored credential.
 */
export function consumesStoredCredential(
  catalog: { kind: 'static'; specs: readonly CredentialSpec[] } | { kind: 'dynamic' },
  vendor: string,
  kind: StoredCredentialKind
): boolean {
  return (
    catalog.kind === 'static' &&
    catalog.specs.some(spec => spec.vendor === vendor && spec.kinds.includes(CONSUMED_KIND[kind]))
  );
}

/**
 * Registration entry for a provider in the provider registry.
 * Each entry carries metadata, a factory, and model-compatibility logic.
 * The registry is the source of truth for provider identity, capabilities, and display.
 */
export interface ProviderRegistration {
  /** Unique provider identifier — used in YAML, config, DB */
  id: string;

  /** Human-readable name for UI display */
  displayName: string;

  /** Instantiate a provider */
  factory: () => IAgentProvider;

  /** Static capability declaration — owns engine capability decisions */
  capabilities: ProviderCapabilities;

  /** Whether this is a built-in (maintained by core team) or community provider */
  builtIn: boolean;

  /**
   * Credentials this agent can consume. Required: registering an agent without
   * declaring its credential surface is a bug, not a default (#1955) — the
   * connectable-vendor catalog and the agent→credential matrix in
   * GET /api/auth/providers are derived from these declarations.
   */
  credentials: ProviderCredentialCatalog;

  /**
   * Validate and normalize authored provider defaults, for `.archon/config.yaml`
   * and for a per-run config layer alike. Execution-time parsing stays defensive
   * and tolerant; an authored setting must reject values the provider would
   * otherwise silently discard.
   */
  parseConfig: ProviderConfigParser;

  /** Accepts vendor/model refs without an agent prefix; at most one registry entry owns them. */
  ownsUnprefixedModelRefs?: true;

  /** Where this provider loads named skills from; see {@link SkillDiscovery}. */
  skillDiscovery?: SkillDiscovery;
}

export function hasValidProviderCapabilities(capabilities: ProviderCapabilities): boolean {
  return capabilities.sessionFork !== true || capabilities.sessionResume;
}

function assertValidCapabilities(entry: ProviderRegistration): void {
  if (!hasValidProviderCapabilities(entry.capabilities)) {
    throw new Error(`Provider '${entry.id}' cannot advertise sessionFork without sessionResume`);
  }
}

export function assertProviderRegistrationAllowed(
  entry: ProviderRegistration,
  existing: Iterable<ProviderRegistration>
): void {
  const registrations = [...existing];
  if (registrations.some(provider => provider.id === entry.id)) {
    throw new Error(`Provider '${entry.id}' is already registered`);
  }
  const owner = registrations.find(provider => provider.ownsUnprefixedModelRefs);
  if (entry.ownsUnprefixedModelRefs && owner) {
    throw new Error(`Provider '${owner.id}' already owns unprefixed model refs`);
  }
  assertValidCapabilities(entry);
}

/**
 * Standardized error for unknown provider types.
 * Thrown by getAgentProvider() — all surfaces (CLI, server, orchestrator, workflows)
 * get the same error shape and message format.
 */
export class UnknownProviderError extends Error {
  readonly fixes: readonly string[];

  constructor(
    public readonly requestedProvider: string,
    public readonly registeredProviders: string[],
    problem: ProviderProblem = unknownProvider(requestedProvider, registeredProviders)
  ) {
    super(problem.message);
    this.name = 'UnknownProviderError';
    this.fixes = problem.fixes;
  }
}

/** A provider-owned strict run-config parser rejected one field. */
export class InvalidProviderRunConfigError extends Error {
  constructor(
    public readonly fieldPath: string,
    message: string
  ) {
    super(message);
    this.name = 'InvalidProviderRunConfigError';
  }
}

/** No factory: engine instances must pass through the host's provider admission. */
export type ProviderDescriptor = Omit<ProviderRegistration, 'factory'>;

export interface ProviderRegistry {
  unavailable?(id: string): ProviderProblem | undefined;
  get(id: string): ProviderDescriptor | undefined;
  list(): readonly ProviderDescriptor[];
}

export function requireProvider(registry: ProviderRegistry, id: string): ProviderDescriptor {
  const provider = registry.get(id);
  if (!provider)
    throw new UnknownProviderError(
      id,
      registry.list().map(entry => entry.id),
      missingProvider(registry, id)
    );
  return provider;
}

/**
 * Why `providerId` cannot use the user's stored `vendor` credential, naming the providers
 * that can. Preflight and `doctor` both report it, so the advice cannot drift apart.
 */
export function unconsumedStoredCredential(
  registry: ProviderRegistry,
  providerId: string,
  vendor: string,
  kind: StoredCredentialKind
): ProviderProblem {
  const consumers = registry
    .list()
    .filter(p => consumesStoredCredential(p.credentials, vendor, kind))
    .map(p => `\`provider: ${p.id}\``)
    .join(' or ');
  const stored = `the ${vendor} ${kind === 'oauth' ? 'subscription' : 'API key'} connected in Archon`;
  const ownKey = `give ${providerId} its own ${vendor} API key`;
  if (!consumers)
    return {
      message: `${stored} cannot be used by ${providerId}. To use ${providerId}, ${ownKey}.`,
      fixes: [ownKey],
    };
  const useConsumer = `Use ${consumers}`;
  return {
    message: `${stored} runs on ${consumers}, not on ${providerId}. ${useConsumer}, or ${ownKey}.`,
    fixes: [useConsumer, ownKey],
  };
}

export function parseProviderRunModel(provider: ProviderDescriptor, model: string): string {
  const parsed = provider.parseConfig({ model }, 'run');
  if (typeof parsed.model !== 'string' || parsed.model.trim().length === 0) {
    throw new InvalidProviderRunConfigError('model', 'provider did not accept the model');
  }
  return parsed.model;
}
