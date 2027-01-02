/**
 * Whether a preparation that failed is tried again (`mayPassOnRetry`). Apart from
 * `preparation-refusal.ts`, which every reader of a start loads: this names the errors of each
 * step of a preparation, and only the host that prepares needs them.
 */
import { ConfiguredBaseBranchNotFoundError, GitFailure, InvalidBaseBranchError } from '@archon/git';
import { IsolationFailure, MissingProjectDirectoryError } from '@archon/isolation';
import { InvalidProviderRunConfigError, UnknownProviderError } from '@archon/provider-contract';
import { UserAiPrefsError } from '@archon/workflows/base-ai-profile';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import {
  InstallModelError,
  TierResolutionError,
  UnknownAliasError,
} from '@archon/workflows/model-validation';
import { PackSettingsError } from '@archon/workflows/pack-settings';
import { ForgeRequirementError } from '@archon/workflows/run-forge-access';
import { RunPreflightRefusedError } from '@archon/workflows/run-preflight-refusal';
import { ContinuedItemProjectError } from '@archon/workflows/schemas/workflow-run';
import { ConcurrencyConfigError } from '@archon/workflows/store';
import { WorkflowRequirementError } from '@archon/workflows/utils/workflow-requirements';
import { WorkflowInputContractError } from '@archon/workflows/workflow-inputs';
import {
  AmbiguousSourcePackError,
  DefinitionViewError,
  InvalidSourcePackError,
} from '@archon/workflows/workflow-source';
import { ConfigParseError, InvalidConfigError } from '../config/config-validation';
import { InvalidRunConfigError } from '../config/run-config';
import { AppNotInstalledError, AppPrivateKeyError } from '../github-auth/errors';
import { RepositoryCloneError } from '../handlers/managed-checkout';
import { CheckoutCodebaseAmbiguousError } from '../services/codebase-checkout-resolver';
import { ProjectRegistrationError } from '../services/registration-remote';
import { DefinitionSourceError } from './definition-source';
import {
  preparationRefusal,
  preparationStageFailure,
  type PreparationStage,
} from './preparation-refusal';

/** The errors that say what somebody has to change before the start can be prepared. */
const LASTING = [
  // Credentials, model presets and bindings, the landing branch, and `StartRefusedError`.
  RunPreflightRefusedError,
  ForgeRequirementError,
  WorkflowRequirementError,
  WorkflowInputContractError,
  PackSettingsError,
  InvalidConfigError,
  ConfigParseError,
  InvalidRunConfigError,
  ConcurrencyConfigError,
  UnknownProviderError,
  InvalidProviderRunConfigError,
  UnknownAliasError,
  InstallModelError,
  TierResolutionError,
  CheckoutCodebaseAmbiguousError,
  ContinuedItemProjectError,
  ConfiguredBaseBranchNotFoundError,
  InvalidBaseBranchError,
  AmbiguousSourcePackError,
  InvalidSourcePackError,
  DefinitionViewError,
  AppNotInstalledError,
  AppPrivateKeyError,
  FileStoreUnsupportedError,
  MissingProjectDirectoryError,
] as const;

/** The kinds of a Git or isolation failure that do not say what is wrong, or that time ran out. */
const PASSING_KINDS: readonly IsolationFailure['kind'][] = [
  'unclassified',
  'timeout',
  'coverage_fetch',
  'coverage_ancestry',
];

/**
 * Whether the same start may get past `error`, thrown at `stage`, when it is prepared again. No
 * refusal with a reason of its own does. Otherwise the first error of the cause chain that is
 * known decides, by its class and kind, never by its text. An error nobody has classified may
 * pass: nothing has run yet, so trying again costs minutes, while a refusal waits for an operator.
 */
export function mayPassOnRetry(error: unknown, stage: PreparationStage): boolean {
  if (preparationRefusal(error, stage).refusal !== preparationStageFailure(stage)) return false;
  for (let current = error; current instanceof Error; current = current.cause) {
    const passes = knownToPass(current);
    if (passes !== undefined) return passes;
  }
  return true;
}

/** What `error` itself says of that, or undefined when only its cause can. */
function knownToPass(error: Error): boolean | undefined {
  if (LASTING.some(known => error instanceof known)) return false;
  // Preferences that could not be read, unlike ones that name something the install lacks.
  if (error instanceof UserAiPrefsError) return error.kind === 'unreadable';
  // It wraps a failed read, or refuses the definitions itself.
  if (error instanceof DefinitionSourceError) return error.cause === undefined ? false : undefined;
  if (error instanceof ProjectRegistrationError) return error instanceof RepositoryCloneError;
  if (error instanceof GitFailure || error instanceof IsolationFailure)
    return PASSING_KINDS.includes(error.kind);
  return undefined;
}
