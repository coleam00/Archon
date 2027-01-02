/**
 * Model alias resolver — pure classification + lookup for workflow `model:` refs.
 *
 * Classifies a model reference string as one of:
 *   - tier keyword (`small` / `medium` / `large`) → looked up in profile with fallback chain
 *   - `@<name>` custom alias → looked up in profile, errors if unknown
 *   - bare literal (anything else) → returned unchanged for SDK pass-through
 *
 * No side effects, no logger, no I/O — apart from the provider registry lookup
 * the effort helpers below need, which is the same static-capability read the
 * loader and DAG executor already do. The `ResolvedAiProfile` is built once by
 * `buildAiProfile()` from layered config (tier defaults → global tiers → repo
 * tiers → global aliases → repo aliases) and then handed to `resolveModelSpec()`
 * per call.
 */
import {
  type ProviderRegistry,
  parseProviderRunModel,
  missingProviderMessage,
  isMaintainedProvider,
} from '@archon/provider-contract';

import tierDefaults from './defaults/tier-defaults.json';
import { effortNotOfferedMessage, type EffortNotOfferedIssue } from './effort-binding';
import { RunPreflightRefusedError } from './run-preflight-refusal';
import { EFFORT_LEVELS, effortLevelSchema, type EffortLevel } from './schemas/effort';
import {
  runModelBindingsMetadataSchema,
  TIER_NAMES,
  type ModelAliasPreset,
  type ModelBindingLayer,
  type WorkflowModelRef,
  type RawAliasEntry,
  type RawAliasesConfig,
  type RawTiersConfig,
  type ResolvedAiProfile,
  type ResolvedRunModelOverrides,
  type RunModelBindingsMetadata,
  type RunModelOverrides,
  type TierName,
} from './schemas/model-binding';

import {
  aliasNameError,
  findPreset,
  findTierPreset,
  isTierName,
  ModelBindingError,
  resolveTierWithFallback,
  TierResolutionError,
} from './model-tiers';

export {
  ALIAS_NAME_RULE,
  aliasNameError,
  isTierName,
  resolveTierWithFallback,
  TierResolutionError,
  tierResolutionMessage,
  tierSetupInstructions,
  TIER_DOCS_URL,
  TIER_SETTINGS_PATH,
} from './model-tiers';
export { TIER_NAMES };
export type {
  ModelAliasPreset,
  WorkflowModelRef,
  RawAliasEntry,
  RawAliasesConfig,
  RawTiersConfig,
  ResolvedAiProfile,
  ResolvedRunModelOverrides,
  RunModelBindingsMetadata,
  RunModelOverrides,
  TierName,
};

export const RUN_MODEL_BINDINGS_METADATA_KEY = 'model_bindings';

/** What resolveModelSpec returns */
export type ResolvedModelSpec = ModelAliasPreset | { literal: string };

const TIER_DEFAULTS = tierDefaults as Record<
  string,
  Record<TierName, { model: string; effort?: EffortLevel }>
>;

function assertAliasName(name: string): void {
  const error = aliasNameError(name);
  if (error !== null) throw new ModelBindingError(error);
}

function assertValidEntry(name: string, entry: RawAliasEntry): void {
  if (Object.hasOwn(entry, 'thinking')) {
    throw new Error(`Model binding '${name}' uses removed 'thinking:'; use 'effort:' instead.`);
  }
  if (typeof entry.provider !== 'string' || entry.provider.length === 0) {
    throw new Error(`Alias '${name}' has invalid provider — must be a non-empty string.`);
  }
  if (typeof entry.model !== 'string' || entry.model.length === 0) {
    throw new Error(`Alias '${name}' has invalid model — must be a non-empty string.`);
  }
}

function assertValidPersistedPreset(
  providers: ProviderRegistry,
  name: string,
  entry: ModelAliasPreset
): void {
  if (
    entry.effort !== undefined &&
    !isEffortValidForProvider(providers, entry.provider, entry.effort)
  ) {
    throw new Error(`Model binding '${name}' has an invalid effort.`);
  }
}

export type RunModelPresetValidationIssue =
  | { kind: 'unknown-provider'; provider: string; field: 'provider'; reason: string }
  | { kind: 'invalid-model'; provider: string; model: string; reason: string; field: 'model' }
  | { kind: 'unsupported-effort'; provider: string; effort: string; field: 'effort' }
  | {
      kind: 'invalid-effort';
      provider: string;
      effort: string;
      valid: readonly string[];
      field: 'effort';
    }
  | EffortNotOfferedIssue;

function runModelPresetValidationMessage(issue: RunModelPresetValidationIssue): string {
  switch (issue.kind) {
    case 'unknown-provider':
      return issue.reason;
    case 'invalid-model':
      return `has invalid ${issue.provider} model '${issue.model}': ${issue.reason}`;
    case 'unsupported-effort':
      return `cannot apply effort to provider '${issue.provider}'`;
    case 'invalid-effort':
      return (
        `has invalid ${issue.provider} effort '${issue.effort}'. ` +
        `Valid: ${issue.valid.join(', ')}`
      );
    case 'effort-not-offered':
      return effortNotOfferedMessage(issue);
  }
}

/** A strict execution-input preset failed a provider-owned semantic invariant. */
export class RunModelPresetValidationError extends RunPreflightRefusedError {
  constructor(readonly issue: RunModelPresetValidationIssue) {
    super(runModelPresetValidationMessage(issue));
    this.name = 'RunModelPresetValidationError';
  }
}

/**
 * Validate and canonicalize a model preset that will directly affect one run.
 * Ordinary layered config remains tolerant; every strict execution-input path
 * (fresh config, explicit overrides, and persisted overrides) shares this gate.
 */
export function normalizeStrictRunModelPreset(
  providers: ProviderRegistry,
  preset: ModelAliasPreset
): ModelAliasPreset {
  const provider = providers.get(preset.provider);
  if (!provider) {
    throw new RunModelPresetValidationError({
      kind: 'unknown-provider',
      provider: preset.provider,
      reason: missingProviderMessage(providers, preset.provider),
      field: 'provider',
    });
  }

  let model: string;
  try {
    model = parseProviderRunModel(provider, preset.model);
  } catch (error) {
    throw new RunModelPresetValidationError({
      kind: 'invalid-model',
      provider: preset.provider,
      model: preset.model,
      reason: error instanceof Error ? error.message : String(error),
      field: 'model',
    });
  }

  if (preset.effort !== undefined) {
    const valid = validEffortsForProvider(providers, preset.provider);
    if (valid === null) {
      throw new RunModelPresetValidationError({
        kind: 'unsupported-effort',
        provider: preset.provider,
        effort: preset.effort,
        field: 'effort',
      });
    }
    if (!valid.includes(preset.effort)) {
      throw new RunModelPresetValidationError({
        kind: 'invalid-effort',
        provider: preset.provider,
        effort: preset.effort,
        valid,
        field: 'effort',
      });
    }
  }

  return model === preset.model ? preset : { ...preset, model };
}

function normalizePersistedOverridePreset(
  providers: ProviderRegistry,
  name: string,
  entry: ModelAliasPreset
): ModelAliasPreset {
  try {
    return normalizeStrictRunModelPreset(providers, entry);
  } catch (error) {
    if (!(error instanceof RunModelPresetValidationError)) throw error;
    throw new Error(`Model binding '${name}' ${error.message}.`);
  }
}

function assertValidTierName(name: string): asserts name is TierName {
  if (!isTierName(name)) {
    throw new Error(`Tier name '${name}' is invalid. Supported tiers: ${TIER_NAMES.join(', ')}.`);
  }
}

function toModelAliasPreset(entry: RawAliasEntry): ModelAliasPreset {
  return {
    provider: entry.provider,
    model: entry.model,
    ...(entry.effort !== undefined ? { effort: entry.effort } : {}),
  };
}

/** Each tier layer and the name a report gives it, lowest first. */
const TIER_LAYERS = {
  /** Tier overrides from ~/.archon/config.yaml. */
  globalTiers: 'install',
  /** Repository overrides from .archon/config.yaml, above global tiers. */
  repoTiers: 'project',
  /** Per-user overrides from the database, above repository tiers. */
  userTiers: 'user',
  /** One invocation's sparse rebindings, above user tiers. */
  runTiers: 'run',
} as const satisfies Record<string, ModelBindingLayer>;

/** Each alias layer and the name a report gives it, lowest first. */
const ALIAS_LAYERS = {
  /** Aliases from ~/.archon/config.yaml. */
  globalAliases: 'install',
  /** Repository aliases from .archon/config.yaml, above global aliases. */
  repoAliases: 'project',
  /** Per-user aliases from the database, above repository aliases. */
  userAliases: 'user',
  /** One invocation's sparse rebindings, above user aliases. */
  runAliases: 'run',
} as const satisfies Record<string, ModelBindingLayer>;

export type BuildAiProfileOptions = {
  [Layer in keyof typeof TIER_LAYERS]?: RawTiersConfig;
} & {
  [Layer in keyof typeof ALIAS_LAYERS]?: RawAliasesConfig;
};

const layerKeys = <Layers extends object>(layers: Layers): (keyof Layers)[] =>
  Object.keys(layers) as (keyof Layers)[];

/**
 * Build a ResolvedAiProfile by layering tier defaults → global tiers → repo tiers
 * → per-user tiers → run tiers → global aliases → repo aliases → per-user aliases → run aliases,
 * recording in `setBy` the layer that bound each name last.
 * Throws if any alias name collides with a reserved tier name, or if an alias
 * entry has an empty provider or model string, or if an alias key lacks the `@` prefix.
 */
export function buildAiProfile(
  defaultProvider: string | undefined,
  options: BuildAiProfileOptions = {}
): ResolvedAiProfile {
  const aliases = defaultTierAliases(defaultProvider);
  const setBy: Record<string, ModelBindingLayer> = Object.fromEntries(
    Object.keys(aliases).map(tier => [tier, 'built-in'])
  );
  const bind = (
    layer: ModelBindingLayer,
    bindings: RawTiersConfig | RawAliasesConfig | undefined,
    assertName: (name: string) => void
  ): void => {
    for (const [name, entry] of Object.entries(bindings ?? {})) {
      assertName(name);
      assertValidEntry(name, entry);
      aliases[name] = toModelAliasPreset(entry);
      setBy[name] = layer;
    }
  };
  for (const key of layerKeys(TIER_LAYERS))
    bind(TIER_LAYERS[key], options[key], assertValidTierName);
  for (const key of layerKeys(ALIAS_LAYERS)) bind(ALIAS_LAYERS[key], options[key], assertAliasName);

  // Profiles are persisted in JSON run metadata, where `undefined` is invalid.
  return { ...(defaultProvider !== undefined ? { defaultProvider } : {}), aliases, setBy };
}

function defaultTierAliases(defaultProvider: string | undefined): Record<string, ModelAliasPreset> {
  const aliases: Record<string, ModelAliasPreset> = {};
  const tierEntries = defaultProvider === undefined ? undefined : TIER_DEFAULTS[defaultProvider];
  if (tierEntries && defaultProvider !== undefined) {
    for (const tier of TIER_NAMES) {
      const entry = tierEntries[tier];
      if (entry) {
        aliases[tier] = {
          provider: defaultProvider,
          model: entry.model,
          ...(entry.effort !== undefined ? { effort: entry.effort } : {}),
        };
      }
    }
  }

  return aliases;
}

function presetForOverrideTarget(profile: ResolvedAiProfile, name: string): ModelAliasPreset {
  if (isTierName(name)) return resolveTierWithFallback(profile, name).preset;
  assertAliasName(name);
  const preset = findPreset(profile, name);
  if (!preset) {
    throw new ModelBindingError(
      `Alias '${name}' is not configured, so a bare model id has no provider to keep. Use <provider>/<model>, a tier, or another @alias.`
    );
  }
  return preset;
}

function normalizeRunOverridePreset(
  providers: ProviderRegistry,
  targetName: string,
  preset: RawAliasEntry
): RawAliasEntry {
  try {
    return normalizeStrictRunModelPreset(providers, preset);
  } catch (error) {
    if (!(error instanceof RunModelPresetValidationError)) throw error;
    throw new ModelBindingError(`Model override '${targetName}' ${error.message}.`);
  }
}

function resolveRunOverrideSpec(
  providers: ProviderRegistry,
  profile: ResolvedAiProfile,
  targetName: string,
  rawSpec: string
): RawAliasEntry {
  const spec = rawSpec.trim();
  if (!spec) throw new ModelBindingError(`Model override '${targetName}' has an empty spec.`);

  if (isTierName(spec) || spec.startsWith('@')) {
    const resolved = resolveModelSpec(profile, spec);
    if (isLiteralSpec(resolved)) {
      throw new ModelBindingError(`Model override '${targetName}' could not resolve '${spec}'.`);
    }
    return normalizeRunOverridePreset(providers, targetName, { ...resolved });
  }

  const slash = spec.indexOf('/');
  if (slash === -1) {
    const target = presetForOverrideTarget(profile, targetName);
    return normalizeRunOverridePreset(providers, targetName, {
      provider: target.provider,
      model: spec,
    });
  }

  const prefix = spec.slice(0, slash);
  const remainder = spec.slice(slash + 1);
  if (providers.get(prefix) || isMaintainedProvider(prefix)) {
    if (remainder.length === 0) {
      throw new ModelBindingError(`Model override '${targetName}' has an empty model id.`);
    }
    return normalizeRunOverridePreset(providers, targetName, {
      provider: prefix,
      model: remainder,
    });
  }

  const owners = providers.list().filter(provider => provider.ownsUnprefixedModelRefs);
  if (owners.length > 1) {
    throw new ModelBindingError(
      `Model override '${targetName}' has ambiguous unprefixed model ownership: ${owners
        .map(provider => provider.id)
        .sort()
        .join(', ')}.`
    );
  }
  const owner = owners[0];
  const invalid = `Model override '${targetName}' has invalid model '${spec}'. Expected <agent>/<model> or <vendor>/<model>.`;
  if (!owner) throw new ModelBindingError(invalid);
  try {
    parseProviderRunModel(owner, spec);
  } catch (cause) {
    throw new ModelBindingError(invalid, { cause });
  }
  return normalizeRunOverridePreset(providers, targetName, { provider: owner.id, model: spec });
}

/**
 * Resolve one invocation's string mappings against the already-layered lower
 * profile. This is the only transport-to-profile boundary used by CLI and HTTP.
 */
export function resolveRunModelOverrides(
  providers: ProviderRegistry,
  profile: ResolvedAiProfile,
  overrides: RunModelOverrides | undefined
): ResolvedRunModelOverrides {
  if (!overrides) return {};

  const tiers: RawTiersConfig = {};
  for (const [name, spec] of Object.entries(overrides.tiers ?? {})) {
    assertValidTierName(name);
    tiers[name] = resolveRunOverrideSpec(providers, profile, name, spec);
  }

  const aliases: RawAliasesConfig = {};
  // An alias nobody configured can still be bound for one run: a workflow's model
  // preference list may name it (#3266). Only a bare model id needs an existing binding,
  // for its provider, and resolveRunOverrideSpec asks for one then.
  for (const [name, spec] of Object.entries(overrides.aliases ?? {})) {
    assertAliasName(name);
    aliases[name] = resolveRunOverrideSpec(providers, profile, name, spec);
  }

  return {
    ...(Object.keys(tiers).length > 0 ? { tiers } : {}),
    ...(Object.keys(aliases).length > 0 ? { aliases } : {}),
  };
}

/** The unusable user bindings that `bound`, a layer above the user's, does not replace. */
export function unusableExcept(
  unusable: ResolvedAiProfile['unusableUserBindings'],
  bound: Readonly<Record<string, unknown>>
): Pick<ResolvedAiProfile, 'unusableUserBindings'> {
  const left = Object.entries(unusable ?? {}).filter(([name]) => !Object.hasOwn(bound, name));
  return { unusableUserBindings: left.length > 0 ? Object.fromEntries(left) : undefined };
}

/** Apply already validated sparse run bindings without rebuilding lower config layers. */
export function applyResolvedRunModelOverrides(
  profile: ResolvedAiProfile,
  overrides: ResolvedRunModelOverrides
): ResolvedAiProfile {
  const bound = { ...overrides.tiers, ...overrides.aliases };
  return {
    ...profile,
    ...unusableExcept(profile.unusableUserBindings, bound),
    aliases: { ...profile.aliases, ...bound },
    ...(profile.setBy && {
      setBy: {
        ...profile.setBy,
        ...Object.fromEntries(Object.keys(bound).map(name => [name, 'run' as const])),
      },
    }),
  };
}

/** Parse repeated CLI `name=spec` mappings into the shared transport shape. */
export function parseRunModelAssignments(assignments: readonly string[]): RunModelOverrides {
  const tiers: Partial<Record<TierName, string>> = {};
  const aliases: Record<string, string> = {};
  const seen = new Set<string>();

  for (const assignment of assignments) {
    const equals = assignment.indexOf('=');
    if (equals <= 0 || equals === assignment.length - 1) {
      throw new Error(
        `Invalid --model '${assignment}'. Expected <small|medium|large|@alias>=<model>.`
      );
    }
    const name = assignment.slice(0, equals).trim();
    const spec = assignment.slice(equals + 1).trim();
    if (name.length === 0 || spec.length === 0) {
      throw new Error(
        `Invalid --model '${assignment}'. Expected <small|medium|large|@alias>=<model>.`
      );
    }
    if (seen.has(name)) throw new Error(`Duplicate --model binding '${name}'.`);
    seen.add(name);

    if (isTierName(name)) {
      tiers[name] = spec;
    } else {
      assertAliasName(name);
      aliases[name] = spec;
    }
  }

  return {
    ...(Object.keys(tiers).length > 0 ? { tiers } : {}),
    ...(Object.keys(aliases).length > 0 ? { aliases } : {}),
  };
}

export function hasRunModelOverrides(overrides: ResolvedRunModelOverrides): boolean {
  return (
    Object.keys(overrides.tiers ?? {}).length > 0 || Object.keys(overrides.aliases ?? {}).length > 0
  );
}

export function runOverrideAppliesToRef(
  overrides: ResolvedRunModelOverrides,
  ref: string | undefined
): boolean {
  if (!ref) return false;
  if (isTierName(ref)) return overrides.tiers?.[ref] !== undefined;
  return ref.startsWith('@') && overrides.aliases?.[ref] !== undefined;
}

export function createRunModelBindingsMetadata(
  overrides: ResolvedRunModelOverrides,
  effective: ResolvedAiProfile
): RunModelBindingsMetadata {
  return {
    overrides: {
      ...(overrides.tiers ? { tiers: { ...overrides.tiers } } : {}),
      ...(overrides.aliases ? { aliases: { ...overrides.aliases } } : {}),
    },
    effective: {
      ...(effective.defaultProvider !== undefined
        ? { defaultProvider: effective.defaultProvider }
        : {}),
      aliases: Object.fromEntries(
        Object.entries(effective.aliases).map(([name, preset]) => [name, { ...preset }])
      ),
    },
  };
}

function invalidModelBindingsMetadata(path: readonly PropertyKey[]): Error {
  const bindingName = typeof path[2] === 'string' ? path[2] : 'unknown';
  if (path.includes('thinking')) {
    return new Error(
      `Model binding '${bindingName}' uses removed 'thinking:'; use 'effort:' instead.`
    );
  }
  if (path.includes('effort')) {
    return new Error(`Model binding '${bindingName}' has an invalid effort.`);
  }
  if (path[0] === 'overrides' && (path[1] === 'tiers' || path[1] === 'aliases')) {
    return new Error(`Workflow run has invalid model_bindings ${path[1]} metadata.`);
  }
  if (path[0] === 'effective') {
    return new Error('Workflow run has invalid effective model bindings.');
  }
  return new Error('Workflow run has invalid model_bindings metadata.');
}

/** Read metadata written by this module; malformed external JSON fails explicitly. */
export function readRunModelBindingsMetadata(
  providers: ProviderRegistry,
  metadata: Record<string, unknown> | undefined
): RunModelBindingsMetadata | undefined {
  const value = metadata?.[RUN_MODEL_BINDINGS_METADATA_KEY];
  if (value === undefined) return undefined;
  const parsed = runModelBindingsMetadataSchema.safeParse(value);
  if (!parsed.success) {
    throw invalidModelBindingsMetadata(parsed.error.issues[0]?.path ?? []);
  }

  const tiers = Object.fromEntries(
    Object.entries(parsed.data.overrides.tiers ?? {}).map(([name, preset]) => [
      name,
      normalizePersistedOverridePreset(providers, name, preset),
    ])
  );
  const aliases = Object.fromEntries(
    Object.entries(parsed.data.overrides.aliases ?? {}).map(([name, preset]) => [
      name,
      normalizePersistedOverridePreset(providers, name, preset),
    ])
  );
  for (const [name, preset] of Object.entries(parsed.data.effective.aliases)) {
    assertValidPersistedPreset(providers, name, preset);
  }

  return {
    ...parsed.data,
    overrides: {
      ...(parsed.data.overrides.tiers === undefined ? {} : { tiers }),
      ...(parsed.data.overrides.aliases === undefined ? {} : { aliases }),
    },
  };
}

/**
 * The preset a tier or `@alias` ref names in this profile. A literal model, or a ref the
 * profile does not define, names none.
 */
export function findModelRefPreset(
  profile: ResolvedAiProfile,
  ref: string
): ModelAliasPreset | undefined {
  if (isTierName(ref)) return findTierPreset(profile, ref)?.preset;
  return ref.startsWith('@') ? findPreset(profile, ref) : undefined;
}

/** A `@name` model ref the profile does not define. */
export class UnknownAliasError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownAliasError';
  }
}

/** An install `assistants.<provider>.model` that names an alias or tier the profile cannot resolve. */
export class InstallModelError extends Error {
  constructor(
    readonly provider: string,
    readonly model: string,
    cause: TierResolutionError | UnknownAliasError
  ) {
    super(`assistants.${provider}.model '${model}' does not resolve: ${cause.message}`, { cause });
    this.name = 'InstallModelError';
  }
}

/**
 * An install `assistants.<provider>.model`, read the way a `model:` ref is: a literal model
 * stays on `provider`, a tier or `@alias` gives its preset's provider and model. Chat and
 * workflow nodes both read the setting through this, so it means the same in both.
 */
export function resolveInstallModel(
  profile: ResolvedAiProfile,
  provider: string,
  model: string
): { provider: string; model: string; preset?: ModelAliasPreset } {
  let spec: ResolvedModelSpec;
  try {
    spec = resolveModelSpec(profile, model);
  } catch (error) {
    if (error instanceof TierResolutionError || error instanceof UnknownAliasError)
      throw new InstallModelError(provider, model, error);
    throw error;
  }
  if (isLiteralSpec(spec)) return { provider, model: spec.literal };
  return { provider: spec.provider, model: spec.model, preset: spec };
}

/**
 * Classify a `model:` reference and resolve it against the profile.
 *   - tier ('small' | 'medium' | 'large') → preset via fallback chain
 *   - '@<name>' → preset from profile.aliases, or throw if unknown
 *   - anything else → { literal: ref } pass-through
 */
export function resolveModelSpec(profile: ResolvedAiProfile, ref: string): ResolvedModelSpec {
  if (isTierName(ref)) {
    return resolveTierWithFallback(profile, ref).preset;
  }

  if (ref.startsWith('@')) {
    const preset = findPreset(profile, ref);
    if (preset) return preset;
    const defined = Object.keys(profile.aliases);
    const list = defined.length > 0 ? defined.join(', ') : '(none)';
    throw new UnknownAliasError(`Unknown alias '${ref}'. Defined aliases: ${list}`);
  }

  return { literal: ref };
}

/**
 * The one ref a `model:` value selects. A string is itself. A preference list selects its
 * first `@alias` that `profile` defines, else its final entry (a tier or model id, which
 * the schema guarantees). Without a profile there is no config to consult, so a list
 * selects its final entry.
 */
export function selectModelRef(ref: WorkflowModelRef, profile?: ResolvedAiProfile): string;
export function selectModelRef(
  ref: WorkflowModelRef | undefined,
  profile?: ResolvedAiProfile
): string | undefined;
export function selectModelRef(
  ref: WorkflowModelRef | undefined,
  profile?: ResolvedAiProfile
): string | undefined {
  if (ref === undefined || typeof ref === 'string') return ref;
  const fallback = ref[ref.length - 1] as string;
  if (!profile) return fallback;
  return (
    ref.find(entry => entry.startsWith('@') && findPreset(profile, entry) !== undefined) ?? fallback
  );
}

/** True for a single `@alias` ref, which fails on an install that does not define it. */
export function isAliasRef(ref: WorkflowModelRef | undefined): boolean {
  return typeof ref === 'string' && ref.startsWith('@');
}

/**
 * Resolve a `model:` value the way validation must: the ref it selects against `profile`,
 * and for a preference list also its final entry, which an install that defines none of
 * the list's aliases uses. Throws as resolveModelSpec does; returns the selected ref's spec.
 */
export function resolveModelRef(
  profile: ResolvedAiProfile,
  ref: WorkflowModelRef
): ResolvedModelSpec {
  if (typeof ref !== 'string') resolveModelSpec(profile, selectModelRef(ref));
  return resolveModelSpec(profile, selectModelRef(ref, profile));
}

/** Type guard — narrows ResolvedModelSpec to its `{ literal }` variant. */
export function isLiteralSpec(spec: ResolvedModelSpec): spec is { literal: string } {
  return 'literal' in spec;
}

/**
 * The efforts a provider accepts, or `null` when it has no reasoning control at all.
 *
 * Every provider with `effortControl` takes the whole ladder and clamps any rung its SDK
 * lacks to the nearest one it has (#2556), so this answers only whether effort reaches this
 * provider. `checkPresetEntry` decides which effort may be stored.
 */
export function validEffortsForProvider(
  providers: ProviderRegistry,
  provider: string
): readonly EffortLevel[] | null {
  return providers.get(provider)?.capabilities.effortControl ? EFFORT_LEVELS : null;
}

/**
 * Whether a tier or alias entry may be stored, for `archon ai tier|alias set` and the settings
 * routes: the entry with only its own fields, or the refusal, in which `label` names the entry
 * (`tier 'large'`). A wrong effort is refused in the effort schema's own words, which a route's
 * body schema answers with.
 */
export function checkPresetEntry(
  providers: ProviderRegistry,
  label: string,
  { provider, model, effort }: { provider: string; model: string; effort?: string }
): { ok: true; entry: ModelAliasPreset } | { ok: false; error: string } {
  if (providers.get(provider) === undefined)
    return { ok: false, error: `${label}: ${missingProviderMessage(providers, provider)}` };
  const parsed = effortLevelSchema.optional().safeParse(effort);
  if (!parsed.success)
    return { ok: false, error: `${label}: effort: ${parsed.error.issues[0]?.message}` };
  if (parsed.data !== undefined && validEffortsForProvider(providers, provider) === null)
    return { ok: false, error: `Provider '${provider}' does not support effort (${label}).` };
  return { ok: true, entry: toModelAliasPreset({ provider, model, effort: parsed.data }) };
}

/**
 * True if `effort` is acceptable for `provider`. Providers WITHOUT a reasoning
 * control accept any value (we don't block what we can't validate; it's a no-op
 * for them, not an error).
 */
export function isEffortValidForProvider(
  providers: ProviderRegistry,
  provider: string,
  effort: string
): boolean {
  const valid = validEffortsForProvider(providers, provider);
  return valid === null || valid.some(validEffort => validEffort === effort);
}

/** Why a tier/alias preset's `effort` cannot be applied to the resolved provider. */
export type PresetEffortRejection =
  | { ok: false; reason: 'unsupported'; valid: null }
  | { ok: false; reason: 'unknown'; valid: readonly string[] };

/**
 * Decide whether a tier/alias preset's `effort` can be applied to the resolved
 * provider — the one gate the DAG executor and the chat orchestrator must agree
 * on, or the same tier means different reasoning depths in a workflow and in
 * chat.
 *
 * Classifies rather than logs: the two callers keep their own `dag.*` /
 * `orchestrator.*` event namespaces, which is the only thing that differed
 * between them.
 */
export function resolvePresetEffort(
  providers: ProviderRegistry,
  provider: string,
  effort: string
): { ok: true } | PresetEffortRejection {
  const valid = validEffortsForProvider(providers, provider);
  // The provider has no reasoning control at all.
  if (valid === null) return { ok: false, reason: 'unsupported', valid: null };
  if (!valid.some(validEffort => validEffort === effort)) {
    return { ok: false, reason: 'unknown', valid };
  }
  return { ok: true };
}
