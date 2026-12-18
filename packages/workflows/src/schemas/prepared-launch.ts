/**
 * The launch a prepared start runs, as its request stores it (either stored version), and
 * whether admission guards its checkout.
 */
import { z } from 'zod';
import { jsonValueSchema, type JsonValue } from '../output-ref';
import { workflowRunOriginSchema } from './workflow-run';

const jsonObjectSchema = z.record(z.string(), jsonValueSchema);
/**
 * The launch keeps keys it does not know, so the in-place and container lanes name the
 * worktree lane's keys to refuse them: an in-place launch with a branch is wrong, not newer.
 */
const absent = z.never().optional();
const preparedIsolationSchema = z.discriminatedUnion('kind', [
  z.looseObject({
    kind: z.literal('in-place'),
    branch: absent,
    fromBranch: absent,
    baseOverride: absent,
    landing: absent,
  }),
  /**
   * A folder project's run in a container (`runsInContainer` in core). Its own kind, not a
   * key on `in-place`: an older binary refuses to read it and runs nothing, where it would
   * keep an unknown key and run the start in place on the host. The executor reads the
   * container config when the run starts.
   */
  z.looseObject({
    kind: z.literal('container'),
    branch: absent,
    fromBranch: absent,
    baseOverride: absent,
    landing: absent,
  }),
  z.looseObject({
    kind: z.literal('worktree'),
    branch: z.string().min(1).optional(),
    fromBranch: z.string().min(1).optional(),
    baseOverride: z.string().min(1).optional(),
    /**
     * The item's landing branch as preparation read it from the remote. A start whose item
     * still records it takes it without reading the remote again. Releases since 0.16.1 keep
     * an unknown lane key, so an older binary reads the launch and reads the remote itself.
     */
    landing: z.string().min(1).optional(),
  }),
]);

const preparedRunShape = {
  id: z.string().uuid(),
  workflow_name: z.string().min(1),
  codebase_id: z.string().min(1),
  user_message: z.string(),
  metadata: jsonObjectSchema,
  // Absent for a worktree lane: the checkout exists only once execution starts.
  working_path: z.string().min(1).optional(),
};
// Only what the run row cannot carry: the origin, inputs and sealed run configuration
// already live on `run`.
const preparedExecutionSchema = z.looseObject({
  cwd: z.string().min(1),
  conversationId: z.string().min(1),
  isolation: preparedIsolationSchema,
});

const preparedWorkflowLaunchV2Schema = z.looseObject({
  version: z.literal(2),
  run: z.looseObject({
    ...preparedRunShape,
    origin: workflowRunOriginSchema.loose().optional(),
    /**
     * The run a restart or an operator start continues (`startOverrides.continuation`),
     * written onto the new run's row at admission. The run keeps unknown keys, so an older
     * binary admits the start without the link.
     */
    adopted_from_run_id: z.string().min(1).optional(),
  }),
  execution: preparedExecutionSchema,
});

/**
 * Launches written before runs could omit provenance. A queued one stays readable, and
 * its conversation and acting user become the run's origin when it is read.
 */
const preparedWorkflowLaunchV1Schema = z
  .object({
    version: z.literal(1),
    run: z.object({
      ...preparedRunShape,
      conversation_id: z.string().min(1),
      user_id: z.string().min(1),
    }),
    execution: preparedExecutionSchema,
  })
  .transform(
    ({ run: { conversation_id, user_id, ...run }, execution }): PreparedWorkflowLaunch => ({
      version: 2,
      run: { ...run, origin: { conversationId: conversation_id, userId: user_id } },
      execution,
    })
  );

/** Reads either stored version; every reader receives version 2. */
export const preparedWorkflowLaunchSchema = z.union([
  preparedWorkflowLaunchV2Schema,
  preparedWorkflowLaunchV1Schema,
]);
export type PreparedWorkflowLaunch = z.infer<typeof preparedWorkflowLaunchV2Schema>;

export const ADMISSION_CHECKOUT_GUARD_METADATA_KEY = 'admission_checkout_guard';
/**
 * The providers a binding start's nodes invoke, recorded at preparation so admission can hold
 * the start while one of them waits for a usage limit (`usageLimitHolder`).
 */
export const START_PROVIDERS_METADATA_KEY = 'start_providers';

/** An admission fact a launch records (`readAdmissionCheckoutGuard`, `readStartProviders`) that does not read. */
export class AdmissionMetadataError extends Error {
  constructor(requestId: string, key: string, expected: string) {
    super(`Invalid ${key} for request '${requestId}': expected ${expected}`);
    this.name = 'AdmissionMetadataError';
  }
}

/** Older writers did not record the declaration, so their launches remain guarded. */
export function readAdmissionCheckoutGuard(launch: PreparedWorkflowLaunch): boolean {
  const value = launch.run.metadata[ADMISSION_CHECKOUT_GUARD_METADATA_KEY];
  if (value === undefined) return true;
  if (typeof value !== 'boolean')
    throw new AdmissionMetadataError(
      launch.run.id,
      ADMISSION_CHECKOUT_GUARD_METADATA_KEY,
      'a boolean'
    );
  return value;
}

/**
 * The admission facts a binding start's launch records at preparation: whether it guards its
 * checkout (`readAdmissionCheckoutGuard`) and the distinct providers its nodes invoke
 * (`readStartProviders`), from the run's credential requirements.
 */
export function admissionMetadata(
  workflow: { mutates_checkout?: boolean },
  requirements: readonly { provider: string }[]
): Record<string, JsonValue> {
  return {
    [ADMISSION_CHECKOUT_GUARD_METADATA_KEY]: workflow.mutates_checkout !== false,
    [START_PROVIDERS_METADATA_KEY]: [...new Set(requirements.map(({ provider }) => provider))],
  };
}

const startProvidersSchema = z.array(z.string().min(1));

/**
 * The providers `launch` records (`START_PROVIDERS_METADATA_KEY`). None for a launch that
 * records none: a hand start, or a start an older binary prepared, is never held for a usage
 * limit.
 */
export function readStartProviders(launch: PreparedWorkflowLaunch): readonly string[] {
  const value = launch.run.metadata[START_PROVIDERS_METADATA_KEY];
  if (value === undefined) return [];
  const parsed = startProvidersSchema.safeParse(value);
  if (!parsed.success)
    throw new AdmissionMetadataError(
      launch.run.id,
      START_PROVIDERS_METADATA_KEY,
      'a list of provider ids'
    );
  return parsed.data;
}
