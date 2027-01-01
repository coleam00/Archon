/**
 * What becomes of a start whose preparation failed (`settleFailedPreparation`): left for the
 * installed engine, prepared again later, or refused.
 */
import { redactCredentialText } from '@archon/paths/credential-redaction';
import { engineChangedSinceLoad } from '@archon/paths/engine-fingerprint';
import type { IResourceStartStore } from '@archon/workflows/resource-start-store';
import {
  nextPreparationRetry,
  type PreparationRetry,
} from '@archon/workflows/schemas/preparation-retry';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import type { BindingSource } from '@archon/workflows/schemas/run-metadata';
import { BindingStartsNothingError } from './binding-workflow';
import { mayPassOnRetry } from './preparation-fault';
import {
  forgeRefusalOf,
  preparationRefusal,
  preparationStageFailure,
  type PreparationStage,
} from './preparation-refusal';
import { UnrecordedFaultError } from './resource-start-drain-error';
import {
  type BindingIdentity,
  leaveForInstalledEngine,
  putBackForRetry,
  type RetryingPreparation,
} from './unprepared-start';

/** The start as it was prepared: `source` is the file that made it, when that is known. */
interface PreparedStart {
  startId: string | null;
  intent: ResourceStartBindingIntent;
  retry: PreparationRetry | null;
  source?: BindingSource;
}

/**
 * Settle the preparation of `start` that failed with `error` at `stage`. Nothing has run yet, so
 * what may pass is tried again a few times before an operator is asked. That is returned, not
 * thrown: the pass did not fail, and the start says itself what it waits for. Any other end throws.
 */
export async function settleFailedPreparation(
  store: Pick<IResourceStartStore, 'failStartBindingPreparation' | 'resetStartBindingPreparation'>,
  { startId, intent, retry: previous, source }: PreparedStart,
  identity: BindingIdentity,
  { error, stage, codebaseId }: { error: unknown; stage: PreparationStage; codebaseId?: string }
): Promise<RetryingPreparation> {
  if (engineChangedSinceLoad()) return await leaveForInstalledEngine(store, identity, error);
  const retry = mayPassOnRetry(error, stage)
    ? nextPreparationRetry(previous, new Date())
    : undefined;
  if (retry !== undefined)
    return await putBackForRetry(store, identity, { startId, intent }, error, retry);
  // Configuration and provider errors can contain secret values, so the refusal stores the
  // error's text only with them masked (`preparationRefusal`). The original cause reaches
  // the caller.
  try {
    await store.failStartBindingPreparation({
      ...identity,
      error: preparationStageFailure(stage),
      ...(codebaseId === undefined ? {} : { codebaseId }),
      ...preparationRefusal(error, stage),
      ...forgeRefusalOf(error, intent),
      ...(error instanceof BindingStartsNothingError && source !== undefined
        ? { binding: { ...source, reason: redactCredentialText(error.problem) } }
        : {}),
    });
  } catch (statusError) {
    throw new UnrecordedFaultError(
      `Preparation ${preparationStageFailure(stage)}; recording the rejection also failed.`,
      error,
      statusError
    );
  }
  throw error;
}
