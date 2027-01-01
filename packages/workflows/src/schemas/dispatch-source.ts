import { RUN_DISPATCH_METADATA_KEY, runDispatchMetadataSchema } from './run-metadata';
import type { WorkflowSource } from './workflow';

/**
 * What a prepared start records of its dispatch: only where its workflow was discovered, so a
 * run that ends before the engine claims it still says so. It holds no `base_branch`, which
 * nothing has resolved yet, so `readRunDispatchMetadata` reads no dispatch from it and a
 * continuation resolves one. The claim replaces it with the full record.
 */
export function preparedDispatchMetadata(source: WorkflowSource) {
  return { [RUN_DISPATCH_METADATA_KEY]: { source } };
}

const dispatchSourceSchema = runDispatchMetadataSchema.pick({ source: true });

/** Where the run's workflow was discovered, from a prepared start's record or the full one. */
export function readRunDispatchSource(
  metadata: Record<string, unknown> | undefined
): WorkflowSource | undefined {
  return dispatchSourceSchema.safeParse(metadata?.[RUN_DISPATCH_METADATA_KEY]).data?.source;
}
