/**
 * What a rejected binding preparation stores: the stage it failed at, and the typed reason when
 * the error has one. An exception's text is never stored; it can hold secret values.
 */
import { checkoutHeldBy, PromisedCheckoutError } from '@archon/isolation/types';
import { NoDefaultProviderError } from '@archon/provider-contract';
import { FileSettingError } from '@archon/workflows/pack-settings';
import { PrHeadUnavailableError } from '@archon/workflows/pr-head-start';
import { ForgeRequirementError } from '@archon/workflows/run-forge-access';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';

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
 * held the checkout when it was promised to another start.
 */
export function preparationRefusal(error: unknown, stage: PreparationStage) {
  if (error instanceof PromisedCheckoutError)
    return { refusal: 'checkout_refused', checkoutHeld: checkoutHeldBy(error.holder) } as const;
  if (error instanceof PrHeadUnavailableError) return { refusal: 'checkout_refused' } as const;
  if (error instanceof FileSettingError)
    return { refusal: 'file_setting_missing', fileSetting: error.fileSetting } as const;
  if (error instanceof NoDefaultProviderError) return { refusal: 'no_default_provider' } as const;
  return { refusal: preparationStageFailure(stage) };
}
