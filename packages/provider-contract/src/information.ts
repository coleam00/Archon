import { z } from 'zod';
import { EFFORT_LADDER } from './effort';

export const providerDiagnosticsSchema = z.object({
  checks: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      status: z.enum(['ok', 'warn', 'fail', 'skip']),
      message: z.string(),
      remedy: z.string().optional(),
    })
  ),
});
export type ProviderDiagnostics = z.infer<typeof providerDiagnosticsSchema>;

export const providerDiagnosticDataSchema = z.object({
  diagnosticCode: z.enum(['binary_not_executable', 'binary_not_found', 'invalid_model_config']),
});

/** The code is safe to log or forward. The message can contain local settings or vendor text. */
export class ProviderDiagnosticError extends Error {
  constructor(
    readonly diagnosticCode: z.infer<typeof providerDiagnosticDataSchema>['diagnosticCode'],
    message = 'Provider model discovery failed'
  ) {
    super(message);
    this.name = 'ProviderDiagnosticError';
  }
}

export const providerModelSourceSchema = z.enum(['runtime', 'catalog']);

export const providerModelSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  effortLevels: z.array(z.enum(EFFORT_LADDER)).optional(),
  details: z
    .object({
      provider: z.string(),
      modelId: z.string(),
      reasoning: z.boolean(),
      cost: z.object({ input: z.number(), output: z.number() }),
      contextWindow: z.number(),
    })
    .optional(),
});

export const providerModelListSchema = z.union([
  z.object({
    // The original plugin response signals success by omitting status.
    status: z.never().optional(),
    source: providerModelSourceSchema.optional(),
    models: z.array(providerModelSchema),
  }),
  z.object({
    status: z.literal('not_connected'),
    source: providerModelSourceSchema.optional(),
    models: z.array(z.never()).length(0),
  }),
]);
export type ProviderModelList = z.infer<typeof providerModelListSchema>;
