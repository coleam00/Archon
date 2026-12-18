/**
 * What a rejected binding preparation stores: the stage it failed at, and the typed reason when
 * the error has one. A refusal at a bare stage also stores the error's text as `problem`, as an
 * operator may see it: remote addresses and every secret Archon knows are masked
 * (`redactCredentialText`), so the operator can tell what to fix without the server's log, and
 * it is cut to its first {@link PROBLEM_MAX_LENGTH} characters with a note of the full length.
 * `preparation_error` keeps only the stage, which `trigger fire` and older binaries read.
 */
import { IsolationFailure } from '@archon/isolation';
import { checkoutHeldBy, PromisedCheckoutError } from '@archon/isolation/types';
import { NO_DEFAULT_PROVIDER_REFUSAL, NoDefaultProviderError } from '@archon/provider-contract';
import { FileSettingError } from '@archon/workflows/pack-settings';
import { PrHeadUnavailableError } from '@archon/workflows/pr-head-start';
import { ForgeRequirementError } from '@archon/workflows/run-forge-access';
import { redactCredentialText } from '@archon/paths/credential-redaction';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import {
  BindingMissingInputsError,
  BindingNeedsItemError,
  BindingStartsNothingError,
} from './binding-workflow';

const PREPARATION_STAGES = ['run_as_user', 'run_configuration', 'launch_preparation'] as const;
export type PreparationStage = (typeof PREPARATION_STAGES)[number];

/** The error a binding stores when its preparation fails at `stage`. */
export function preparationStageFailure(stage: PreparationStage): `${PreparationStage}_failed` {
  return `${stage}_failed`;
}

/**
 * Whether a binding's stored error is the stage its preparation failed at. `trigger fire`
 * reads it so a binding another process failed to prepare fails the fire as its own would.
 */
export function isPreparationStageFailure(error: string | null): boolean {
  return PREPARATION_STAGES.some(stage => error === preparationStageFailure(stage));
}

/**
 * The forge refusal a rejected preparation stores: the pack's forge needs, or the head of
 * the pull request a `checkout: pr-head` start was for, named by its workflow.
 */
export function forgeRefusalOf(error: unknown, intent: ResourceStartBindingIntent) {
  if (error instanceof ForgeRequirementError)
    return { forgeRefusal: { pack: error.packKey, failures: error.failures } };
  if (error instanceof PrHeadUnavailableError)
    return { forgeRefusal: { pack: intent.launch.workflowName, failures: [error.failure] } };
  return {};
}

/**
 * Why a rejected preparation refused its start, with the setting when a file names none, or who
 * held the checkout when it was promised to another start; else the stage, with what failed.
 */
export function preparationRefusal(error: unknown, stage: PreparationStage) {
  if (error instanceof PromisedCheckoutError)
    return { refusal: 'checkout_refused', checkoutHeld: checkoutHeldBy(error.holder) } as const;
  // Its text names the pull request, why the forge could not read its head, and the remedy.
  if (error instanceof PrHeadUnavailableError)
    return { refusal: 'checkout_refused', problem: storedProblem(error.message) } as const;
  if (error instanceof FileSettingError)
    return { refusal: 'file_setting_missing', fileSetting: error.fileSetting } as const;
  if (error instanceof NoDefaultProviderError)
    return { refusal: NO_DEFAULT_PROVIDER_REFUSAL } as const;
  // The preflight's own text names why: the daemon it could not reach, or the image to build.
  if (
    error instanceof IsolationFailure &&
    (error.kind === 'docker_unreachable' || error.kind === 'runner_image_missing')
  )
    return { refusal: 'container_unavailable', problem: storedProblem(error.message) } as const;
  // A binding that starts nothing stores its bare problem: the error's own text names a
  // binding, which a restart or an operator start does not have, and adds a period after it.
  if (error instanceof BindingStartsNothingError)
    return { refusal: 'workflow_unknown', problem: storedProblem(error.problem) } as const;
  if (error instanceof BindingMissingInputsError)
    return {
      refusal: 'inputs_missing' as const,
      problem: storedProblem(error.message),
      inputs: [...error.missing],
    };
  if (error instanceof BindingNeedsItemError)
    return { refusal: 'item_missing', problem: storedProblem(error.message) } as const;
  const text = error instanceof Error ? error.message : String(error);
  return { refusal: preparationStageFailure(stage), problem: storedProblem(text) };
}

/**
 * The longest `problem` a refusal stores. A git or setup error can run to pages; its start
 * holds what an operator needs, and attention, the CLI and the console show it whole.
 */
export const PROBLEM_MAX_LENGTH = 2000;

/** `text` masked, then cut to its first {@link PROBLEM_MAX_LENGTH} characters, saying so. */
export function storedProblem(text: string): string {
  // Mask before the cut, so a secret the cut splits cannot survive in part.
  const masked = redactCredentialText(text);
  if (masked.length <= PROBLEM_MAX_LENGTH) return masked;
  return `${masked.slice(0, PROBLEM_MAX_LENGTH)} … (cut to the first ${String(PROBLEM_MAX_LENGTH)} of ${String(masked.length)} characters)`;
}
