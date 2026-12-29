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
 * carry them; `workflowRunConfigLayerRecordSchema` drops them on read.
 */
const RETIRED_QUOTA_POLICY_KEYS = [
  'quotaFallbackDelayMs',
  'quotaMaxAttempts',
  'quotaDeadlineMs',
] as const;

export const workflowRunContinuationConfigSchema = z
  .object({
    toolCallAttentionMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    autoResumeOnQuotaReset: z.boolean().optional(),
  })
  .strict();

/**
 * The `workflows:` block of install and repository config: the run-layer keys plus keys a
 * run layer cannot set. A run layer is sealed into the run's metadata, and an older binary
 * reads it with its own strict run-layer schema, which refuses a key it does not know. A
 * key added only here never enters that payload, so older binaries keep reading it.
 */
export const workflowInstallContinuationConfigSchema = workflowRunContinuationConfigSchema.extend({
  stallMessageLimit: z.number().int().nonnegative().max(10).optional(),
});

/** Sparse configuration values whose consumers still run after dispatch. */
export const workflowRunConfigLayerSchema = z
  .object({
    assistant: z.string().trim().min(1).optional(),
    assistants: z.record(z.string(), providerDefaultsSchema).optional(),
    aliases: runAliasesConfigSchema.optional(),
    tiers: runTiersConfigSchema.optional(),
    workflows: workflowRunContinuationConfigSchema.optional(),
    docsPath: z.string().trim().min(1).optional(),
    envVars: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export type WorkflowRunConfigLayer = z.infer<typeof workflowRunConfigLayerSchema>;

/**
 * The run layer as a recorded run holds it. A layer sealed before the quota keys were
 * removed may still carry them, and a recorded run must stay resumable, so they are
 * dropped here rather than refused.
 */
export const workflowRunConfigLayerRecordSchema = z.preprocess(value => {
  if (!isRecord(value) || !isRecord(value.workflows)) return value;
  const workflows = { ...value.workflows };
  for (const key of RETIRED_QUOTA_POLICY_KEYS) delete workflows[key];
  return { ...value, workflows };
}, workflowRunConfigLayerSchema);

export const workflowRunConfigSourceSchema = z
  .object({
    kind: z.enum(['cli', 'http']),
    label: z.string().min(1),
  })
  .strict();

export type WorkflowRunConfigSource = z.infer<typeof workflowRunConfigSourceSchema>;

export const workflowRunConfigInputSchema = z
  .object({
    layer: workflowRunConfigLayerSchema,
    source: workflowRunConfigSourceSchema,
  })
  .strict();

export type WorkflowRunConfigInput = z.infer<typeof workflowRunConfigInputSchema>;

export const workflowRunConfigMetadataSchema = z
  .object({
    version: z.literal(1),
    ciphertext: z.string().min(1),
    source: workflowRunConfigSourceSchema,
    keys: z.array(z.string().min(1)),
  })
  .strict();

export type WorkflowRunConfigMetadata = z.infer<typeof workflowRunConfigMetadataSchema>;

export type WorkflowContinuationConfig = z.infer<typeof workflowInstallContinuationConfigSchema>;

export type ResolvedWorkflowPolicy = WorkflowContinuationConfig & {
  autoResumeOnQuotaReset: boolean;
};

/**
 * The load error for a raw `workflows:` block that sets a retired quota key, or undefined
 * when it sets none. Read before the schema parses: the keys are no longer in it.
 */
export function retiredQuotaPolicyError(
  workflows: unknown
): { message: string; fix: string } | undefined {
  if (!isRecord(workflows)) return undefined;
  const keys = RETIRED_QUOTA_POLICY_KEYS.filter(key => Object.hasOwn(workflows, key));
  if (keys.length === 0) return undefined;
  const fix = keys.length === 1 ? 'Delete the line.' : 'Delete the lines.';
  const message =
    `workflows.${keys.join(', workflows.')} ` +
    (keys.length === 1 ? 'has been removed. ' : 'have been removed. ') +
    'A run that hits a provider usage limit waits until the reset time the ' +
    'provider reports, and one whose rate limit outlasts its retries waits and tries again; ' +
    `'workflows.autoResumeOnQuotaReset: false' turns that off. ${fix}`;
  return { message, fix };
}
