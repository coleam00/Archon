/**
 * The AI profile a start resolves model refs against, before its own `--model` overrides:
 * file config, then the user's stored AI preferences, then the run's config layer. Run,
 * dry run, chat, validation and doctor all build it here.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import {
  ALIAS_NAME_RULE,
  buildAiProfile,
  isTierName,
  TIER_NAMES,
  unusableExcept,
} from './model-validation';
import type { RawAliasesConfig, RawTiersConfig, ResolvedAiProfile } from './schemas/model-binding';
import type { WorkflowRunConfigLayer } from './schemas/run-config';

const log = createLogger('workflow.base-ai-profile');

/** The stored preferences a profile layers over the file config. */
export interface UserAiPrefsLayer {
  tiers?: RawTiersConfig;
  aliases?: RawAliasesConfig;
  defaultProvider?: string;
  /** Why a stored tier or alias cannot be used, by name. Only a lookup of that name refuses. */
  unusable?: Readonly<Record<string, UserAiPrefsError>>;
  /** Why the stored default cannot be used; `defaultProvider` is then absent. */
  unusableDefault?: UserAiPrefsError;
}

type StoredPart = 'tiers' | 'aliases' | 'default provider or model';

/**
 * `unreadable`: the read failed. `uninstalled`: the tier or alias whose provider is not
 * installed. Otherwise the stored part that is not valid.
 */
export type UserAiPrefsProblem = 'unreadable' | StoredPart | { uninstalled: string };

const PROBLEM_FIXES: Record<'unreadable' | StoredPart, string> = {
  unreadable: 'Check the database with `archon doctor`, then try again.',
  tiers:
    'Set one again with `archon ai tier set <small|medium|large> <provider> <model> --scope user`, or remove one with `archon ai tier unset <small|medium|large> --scope user`. Either command also removes every stored tier that is not valid.',
  aliases:
    'Set one again with `archon ai alias set <@name> <provider> <model> --scope user`, or remove one with `archon ai alias unset <@name> --scope user`. Either command also removes every stored alias that is not valid.',
  'default provider or model':
    'Set it again with `archon ai default <provider> [<model>] --scope user`.',
};

/**
 * The rule a stored part breaks, stated without the stored key: an invalid key may be a
 * value typed in the wrong place, so no stored key reaches this message or the log. The
 * repair command the fix names prints the names it removes.
 */
const PART_RULES: Partial<Record<StoredPart, string>> = {
  aliases: ` ${ALIAS_NAME_RULE}, and each alias names a provider and a model.`,
};

function describeProblem(kind: UserAiPrefsProblem): { problem: string; fix: string } {
  if (kind === 'unreadable') {
    return {
      problem: 'Your stored AI preferences could not be read.',
      fix: PROBLEM_FIXES[kind],
    };
  }
  if (typeof kind === 'string') {
    return {
      problem: `Your stored AI preferences are not valid: ${kind}.${PART_RULES[kind] ?? ''}`,
      fix: PROBLEM_FIXES[kind],
    };
  }
  const name = kind.uninstalled;
  const command = `archon ai ${isTierName(name) ? 'tier' : 'alias'}`;
  return {
    problem: `Your stored AI preferences bind '${name}' to a provider that is not installed.`,
    fix: `Install the provider again, set '${name}' with \`${command} set ${name} <provider> <model> --scope user\`, or remove it with \`${command} unset ${name} --scope user\`.`,
  };
}

/**
 * The user's stored AI preferences are needed and cannot be used. Continuing without them
 * would run a model or provider the user did not choose. The message carries no stored
 * provider or model, so it is shown as is; `cause` is logged, so it must not carry one either.
 */
export class UserAiPrefsError extends Error {
  readonly problem: string;
  readonly fix: string;

  constructor(
    readonly kind: UserAiPrefsProblem,
    cause: unknown
  ) {
    const { problem, fix } = describeProblem(kind);
    super(`${problem} ${fix}`, { cause });
    this.name = 'UserAiPrefsError';
    this.problem = problem;
    this.fix = fix;
  }
}

/**
 * Read a user's preferences. A failure is returned, not thrown, because a start that never
 * resolves through them still runs; {@link buildBaseAiProfile} carries it to the lookup.
 */
export async function readUserAiPrefs<Prefs extends UserAiPrefsLayer>(
  read: () => Promise<Prefs | UserAiPrefsError>
): Promise<Prefs | UserAiPrefsError> {
  try {
    return await read();
  } catch (error) {
    const refusal =
      error instanceof UserAiPrefsError ? error : new UserAiPrefsError('unreadable', error);
    log.warn({ err: refusal.cause }, 'workflow.user_ai_prefs_unusable');
    tellOperator(
      `Your stored AI settings could not be used: ${
        refusal.cause instanceof Error ? refusal.cause.message : String(refusal.cause)
      }`
    );
    return refusal;
  }
}

/** The merged file config's part of a profile (`WorkflowConfig`). */
interface FileModelConfig {
  assistant?: string;
  tiers?: RawTiersConfig;
  aliases?: RawAliasesConfig;
  projectBindings?: readonly string[];
}

/** The merged file config's bindings as the two layers they came from. */
function fileLayers({ tiers, aliases, projectBindings = [] }: FileModelConfig) {
  const split = <Bindings extends RawTiersConfig | RawAliasesConfig>(
    bindings: Bindings | undefined,
    ofProject: boolean
  ): Bindings =>
    Object.fromEntries(
      Object.entries(bindings ?? {}).filter(
        ([name]) => projectBindings.includes(name) === ofProject
      )
    ) as Bindings;
  return {
    globalTiers: split(tiers, false),
    repoTiers: split(tiers, true),
    globalAliases: split(aliases, false),
    repoAliases: split(aliases, true),
  };
}

export function buildBaseAiProfile(
  userPrefs: UserAiPrefsLayer | UserAiPrefsError,
  config: FileModelConfig,
  runLayer?: Pick<WorkflowRunConfigLayer, 'assistant' | 'tiers' | 'aliases'>
): ResolvedAiProfile {
  const runBindings = { runTiers: runLayer?.tiers, runAliases: runLayer?.aliases };
  if (userPrefs instanceof UserAiPrefsError) {
    // Only what the run layer binds is known: the user could have replaced every name below it.
    return {
      ...(runLayer?.assistant !== undefined ? { defaultProvider: runLayer.assistant } : {}),
      ...buildAiProfile(undefined, runBindings),
      userPrefsError: userPrefs,
    };
  }
  // A run layer's assistant replaces the user's default, usable or not.
  const unusableDefault = runLayer?.assistant === undefined ? userPrefs.unusableDefault : undefined;
  const profile = buildAiProfile(
    unusableDefault
      ? undefined
      : (runLayer?.assistant ?? userPrefs.defaultProvider ?? config.assistant),
    {
      ...fileLayers(config),
      userTiers: userPrefs.tiers,
      userAliases: userPrefs.aliases,
      ...runBindings,
    }
  );
  return {
    ...profile,
    ...unusableExcept(
      { ...userPrefs.unusable, ...tiersLeftToDefault(profile, unusableDefault) },
      { ...runLayer?.tiers, ...runLayer?.aliases }
    ),
  };
}

/** The default provider binds each tier no layer names, so those need a usable default. */
function tiersLeftToDefault(
  profile: ResolvedAiProfile,
  unusableDefault: UserAiPrefsError | undefined
): Record<string, UserAiPrefsError> {
  if (!unusableDefault) return {};
  return Object.fromEntries(
    TIER_NAMES.filter(tier => !Object.hasOwn(profile.aliases, tier)).map(tier => [
      tier,
      unusableDefault,
    ])
  );
}
