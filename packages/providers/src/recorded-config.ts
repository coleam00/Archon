import {
  InvalidProviderRunConfigError,
  type ProviderDefaults,
  type ProviderDescriptor,
} from '@archon/provider-contract';
import { removeAt } from './shared/run-config';

/**
 * A `run` refusal of a key the provider's run validator does not know, at `path`. Thrown by
 * the host's descriptor registration so the recorded read can tell it from any other refusal;
 * it is still an `InvalidProviderRunConfigError` to everyone else.
 */
export class UnknownProviderConfigKeyError extends InvalidProviderRunConfigError {
  constructor(
    public readonly path: readonly PropertyKey[],
    message: string
  ) {
    super(path.join('.'), message);
    this.name = 'UnknownProviderConfigKeyError';
  }
}

/**
 * Run defaults a run recorded, possibly written by a newer binary. They are read by the
 * provider's own `run` parser: a key it refuses as unknown is dropped, anything else it
 * refuses still throws. Returned as recorded, still `run` input rather than normalized
 * output, so a later `run` parse reads them as it would have read the original.
 */
export function readRecordedRunDefaults(
  provider: ProviderDescriptor,
  raw: ProviderDefaults
): ProviderDefaults {
  const value = structuredClone(raw);
  for (;;) {
    try {
      provider.parseConfig(value, 'run');
      return value;
    } catch (error) {
      // Each pass removes one key, so the loop ends; a path not in the stored value throws.
      if (!(error instanceof UnknownProviderConfigKeyError) || !removeAt(value, error.path)) {
        throw error;
      }
    }
  }
}
