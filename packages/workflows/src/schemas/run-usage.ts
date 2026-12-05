import { z } from 'zod';
import { tokenUsageSchema } from '@archon/provider-contract';
import type { WorkflowRun } from './workflow-run';

export const runUsageSchema = z.object({
  costUsd: z.number().optional(),
  tokens: tokenUsageSchema.optional(),
  tokensUnknown: z.boolean().optional(),
});
export type RunUsageFigures = z.infer<typeof runUsageSchema>;

function hasUnknownTokenTotal(metadata: WorkflowRun['metadata']): boolean {
  return Object.hasOwn(metadata, fields.unknown) && metadata[fields.unknown] !== false;
}

const fields = {
  cost: 'total_cost_usd',
  unknown: 'total_tokens_unknown',
} as const;

export const runCostMetadataShape = { [fields.cost]: runUsageSchema.shape.costUsd };

const persistedTokensSchema = tokenUsageSchema.omit({
  total: true,
  cost: true,
  calls: true,
  callsPartial: true,
});
const partialTokensSchema = persistedTokensSchema.partial();
type PartialRunUsageFigures = Omit<RunUsageFigures, 'tokens'> & {
  tokens?: z.infer<typeof partialTokensSchema>;
};
const tokenAxes = persistedTokensSchema.keyof().options;
const tokenFields = {
  input: 'total_tokens_in',
  output: 'total_tokens_out',
  cacheRead: 'total_cache_read_tokens',
  cacheWrite: 'total_cache_write_tokens',
  cachePartial: 'total_cache_partial',
} as const satisfies Record<keyof z.infer<typeof persistedTokensSchema>, string>;

/** Where a run stores each total a usage report shows. */
export const runUsageTotalFields = {
  usd: fields.cost,
  inputTokens: tokenFields.input,
  outputTokens: tokenFields.output,
} as const;

export function serializeRunUsage(usage: RunUsageFigures): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  if (usage.costUsd !== undefined) metadata[fields.cost] = usage.costUsd;
  if (usage.tokensUnknown) {
    metadata[fields.unknown] = true;
    for (const axis of tokenAxes) metadata[tokenFields[axis]] = null;
  } else if (usage.tokens !== undefined) {
    for (const axis of tokenAxes) {
      const value = usage.tokens[axis];
      if (value !== undefined) metadata[tokenFields[axis]] = value;
    }
  }
  return metadata;
}

export function parseRunUsage(metadata: WorkflowRun['metadata']): RunUsageFigures;
/** Present a valid recorded axis independently; aggregation still requires both axes. */
export function parseRunUsage(
  metadata: WorkflowRun['metadata'],
  options: { partialTokens: true }
): PartialRunUsageFigures;
export function parseRunUsage(
  metadata: WorkflowRun['metadata'],
  options?: { partialTokens: true }
): PartialRunUsageFigures {
  const cost = metadata[fields.cost];
  const recordedAxis = (field: string): boolean => Object.hasOwn(metadata, field);
  const validAxis = (field: string): boolean => {
    const value = metadata[field];
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
  };
  const parsedTokens = (
    options?.partialTokens ? partialTokensSchema : persistedTokensSchema
  ).safeParse(
    Object.fromEntries(
      tokenAxes.flatMap(axis => {
        const parsed = persistedTokensSchema.shape[axis].safeParse(metadata[tokenFields[axis]]);
        return parsed.success && parsed.data !== undefined ? [[axis, parsed.data]] : [];
      })
    )
  );
  // A present but unusable axis leaves the pair unusable, exactly like a missing one.
  const tokensUnknown =
    hasUnknownTokenTotal(metadata) ||
    (!options?.partialTokens &&
      (recordedAxis(tokenFields.input) || recordedAxis(tokenFields.output)) &&
      !(validAxis(tokenFields.input) && validAxis(tokenFields.output) && parsedTokens.success));
  const tokens = !tokensUnknown && parsedTokens.success ? parsedTokens.data : undefined;
  return {
    costUsd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined,
    ...(tokensUnknown ? { tokensUnknown: true } : { tokens }),
  };
}
