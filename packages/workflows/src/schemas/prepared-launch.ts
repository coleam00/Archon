/**
 * The launch a resource start stores: what its run and execution need, written at
 * preparation and read by every binary that drains or executes the start.
 */
import { z } from 'zod';
import { jsonValueSchema } from '../output-ref';
import { workflowRunOriginSchema } from './workflow-run';

const jsonObjectSchema = z.record(z.string(), jsonValueSchema);
/**
 * The launch keeps keys it does not know, so the in-place lane names the worktree lane's
 * keys to refuse them: an in-place launch with a branch is wrong, not newer.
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
  z.looseObject({
    kind: z.literal('worktree'),
    branch: z.string().min(1).optional(),
    fromBranch: z.string().min(1).optional(),
    baseOverride: z.string().min(1).optional(),
    /**
     * The item's landing branch as preparation read it from the remote. A start whose item
     * still records it takes it without reading the remote again. Releases since 0.17 keep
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
  run: z.looseObject({ ...preparedRunShape, origin: workflowRunOriginSchema.loose().optional() }),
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

export class AdmissionCheckoutGuardError extends Error {
  constructor(readonly requestId: string) {
    super(
      `Invalid ${ADMISSION_CHECKOUT_GUARD_METADATA_KEY} for request '${requestId}': expected a boolean`
    );
    this.name = 'AdmissionCheckoutGuardError';
  }
}

/** Older writers did not record the declaration, so their launches remain guarded. */
export function readAdmissionCheckoutGuard(launch: PreparedWorkflowLaunch): boolean {
  const value = launch.run.metadata[ADMISSION_CHECKOUT_GUARD_METADATA_KEY];
  if (value === undefined) return true;
  if (typeof value !== 'boolean') throw new AdmissionCheckoutGuardError(launch.run.id);
  return value;
}
