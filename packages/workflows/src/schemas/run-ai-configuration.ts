import { z } from 'zod';
import { jsonValueSchema } from '../output-ref';
import { resolvedAiProfileSchema, resolvedRunModelOverridesSchema } from './model-binding';

export const RUN_AI_CONFIGURATION_METADATA_KEY = 'ai_configuration';

/**
 * A run's AI configuration, stored with the run and read back on resume and adoption, possibly
 * by another binary. A key this one does not know is dropped, not refused, at every level of
 * the record, so a later release adds a field without changing `version`. Provider defaults
 * under `assistants` are read through each provider's `recorded` config scope, which drops an
 * unknown key only from an object the provider's schema closes.
 */
export const runAiConfigurationSnapshotSchema = z.object({
  version: z.literal(1),
  assistant: z.string().min(1).optional(),
  assistants: z.record(z.string(), z.record(z.string(), jsonValueSchema)),
  baseAiProfile: resolvedAiProfileSchema,
  modelOverrides: resolvedRunModelOverridesSchema,
});

export type RunAiConfigurationSnapshot = z.infer<typeof runAiConfigurationSnapshotSchema>;
