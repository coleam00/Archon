import { z } from 'zod';
import { rawAliasesConfigSchema, rawTiersConfigSchema } from './schemas/model-binding';
import type { ValidationConfig } from './validator';
import type { LiveWorkflowSourceRoots } from './workflow-source';

export const validationSourceConfigSchema = z.object({
  assistant: z.string().optional(),
  aliases: rawAliasesConfigSchema.optional(),
  tiers: rawTiersConfigSchema.optional(),
  assistants: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  defaults: z
    .object({
      loadDefaultWorkflows: z.boolean().optional(),
      loadDefaultCommands: z.boolean().optional(),
    })
    .optional(),
  commands: z.object({ folder: z.string().optional() }).optional(),
  env: z.record(z.string(), z.string()).optional(),
  envVars: z.record(z.string(), z.string()).optional(),
});

export function workflowValidationConfig(
  config: z.infer<typeof validationSourceConfigSchema>,
  sourceRoots: LiveWorkflowSourceRoots,
  userAiPrefs?: ValidationConfig['userAiPrefs']
): ValidationConfig {
  return {
    sourceRoots,
    userAiPrefs,
    assistant: config.assistant,
    aliases: config.aliases,
    tiers: config.tiers,
    assistants: config.assistants,
    env: config.envVars ?? config.env,
  };
}
