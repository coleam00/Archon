import { isRecord } from '@archon/paths/record';
import { z } from 'zod';
import { runAliasesConfigSchema, runTiersConfigSchema } from './model-binding';

export const DEFAULT_TOOL_CALL_ATTENTION_MS = 30 * 60 * 1000;
/** Messages the engine sends one stalled node attempt before it leaves the stall to the operator. */
export const DEFAULT_STALL_MESSAGE_LIMIT = 2;

const providerDefaultsSchema = z.record(z.string(), z.unknown());

/**
 * Settings of the scheduled quota continuation that a usage-limit wait replaced, removed
 * from the authoring surface: a config file or launch config that sets one fails to load
 * with `retiredQuotaPolicyError`. A sealed run config written before the removal may still
 * carry them; `workflowRunConfigLayerRecordSchema` drops them on read, as it drops any other
 * key the run layer does not declare.
 */
const RETIRED_QUOTA_POLICY_KEYS = [
  'quotaFallbackDelayMs',
  'quotaMaxAttempts',
  'quotaDeadlineMs',
] as const;

const runConfigContinuationShape = {
  toolCallAttentionMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  autoResumeOnQuotaReset: z.boolean().optional(),
};

export const workflowRunContinuationConfigSchema = z.object(runConfigContinuationShape).strict();

/**
 * A sealed run layer's `workflows:` block as recorded: keys a newer binary added are
 * dropped, never trusted. The strict schema above stays the operator-facing one.
 */
export const workflowRunContinuationConfigRecordSchema = z.object(runConfigContinuationShape);

/**
 * The `workflows:` block of install and repository config: the run-layer keys plus keys a
 * run layer cannot set. A run layer is sealed into the run's metadata, so an install-only
 * key stays out of that payload. A recorded run layer reads unknown keys tolerantly
 * (`workflowRunConfigLayerRecordSchema`), so adding a run-layer key does not refuse an
 * older binary that reads this way.
 */
export const workflowInstallContinuationConfigSchema = workflowRunContinuationConfigSchema.extend({
  stallMessageLimit: z.number().int().nonnegative().max(10).optional(),
});

const runConfigLayerShape = {
  assistant: z.string().trim().min(1).optional(),
  assistants: z.record(z.string(), providerDefaultsSchema).optional(),
  aliases: runAliasesConfigSchema.optional(),
  tiers: runTiersConfigSchema.optional(),
  workflows: workflowRunContinuationConfigSchema.optional(),
  docsPath: z.string().trim().min(1).optional(),
  envVars: z.record(z.string(), z.string()).optional(),
};

/** Sparse configuration values whose consumers still run after dispatch. */
export const workflowRunConfigLayerSchema = z.object(runConfigLayerShape).strict();

export type WorkflowRunConfigLayer = z.infer<typeof workflowRunConfigLayerSchema>;

/**
 * The run layer as a recorded run holds it: unknown top-level keys and unknown keys in its
 * `workflows:` block (including retired quota keys) are dropped, never trusted. A run
 * recorded by a newer binary stays readable here, while the strict schema above still
 * refuses operator input.
 */
export const workflowRunConfigLayerRecordSchema = z.object({
  ...runConfigLayerShape,
  workflows: workflowRunContinuationConfigRecordSchema.optional(),
});

const runConfigSourceShape = {
  kind: z.enum(['cli', 'http']),
  label: z.string().min(1),
};

export const workflowRunConfigSourceSchema = z.object(runConfigSourceShape).strict();

const workflowRunConfigSourceRecordSchema = z.object(runConfigSourceShape);

export type WorkflowRunConfigSource = z.infer<typeof workflowRunConfigSourceSchema>;

export const workflowRunConfigInputSchema = z
  .object({
    layer: workflowRunConfigLayerSchema,
    source: workflowRunConfigSourceSchema,
  })
  .strict();

export type WorkflowRunConfigInput = z.infer<typeof workflowRunConfigInputSchema>;

const runConfigMetadataShape = {
  version: z.literal(1),
  ciphertext: z.string().min(1),
  source: workflowRunConfigSourceSchema,
  keys: z.array(z.string().min(1)),
};

export const workflowRunConfigMetadataSchema = z.object(runConfigMetadataShape).strict();

/**
 * A sealed run config envelope as recorded: unknown envelope and source keys a newer binary
 * added are dropped, never trusted. `version` stays 1 and the strict schema above stays the
 * writer and operator contract.
 */
export const workflowRunConfigMetadataRecordSchema = z.object({
  ...runConfigMetadataShape,
  source: workflowRunConfigSourceRecordSchema,
});

export type WorkflowRunConfigMetadata = z.infer<typeof workflowRunConfigMetadataSchema>;

export type WorkflowContinuationConfig = z.infer<typeof workflowInstallContinuationConfigSchema>;

export type ResolvedWorkflowPolicy = WorkflowContinuationConfig & {
  autoResumeOnQuotaReset: boolean;
};

/**
 * The load error for a raw `workflows:` block that sets a retired quota key, or undefined
 * when it sets none. Read before the schema parses: the keys are no longer in it.
 */
export function retiredQuotaPolicyError(workflows: unknown): string | undefined {
  if (!isRecord(workflows)) return undefined;
  const keys = RETIRED_QUOTA_POLICY_KEYS.filter(key => Object.hasOwn(workflows, key));
  if (keys.length === 0) return undefined;
  return (
    `workflows.${keys.join(', workflows.')} ` +
    (keys.length === 1 ? 'has been removed. ' : 'have been removed. ') +
    'A run that hits a provider usage limit waits until the reset time the ' +
    'provider reports, and one whose rate limit outlasts its retries waits and tries again; ' +
    "'workflows.autoResumeOnQuotaReset: false' turns that off. " +
    (keys.length === 1 ? 'Delete the line.' : 'Delete the lines.')
  );
}
