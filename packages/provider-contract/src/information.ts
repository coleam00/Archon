import { z } from 'zod';
import { userCredentialSchema } from './agent-provider';
import type { EffortRung } from './effort';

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

/** The check in which Pi reports its native login, which a stored credential takes precedence over. */
export const PI_CREDENTIALS_CHECK_ID = 'pi-credentials';

/**
 * The Settings scope a model listing answers for: `install` is the install-wide connection
 * (the provider's native login and the server env), `user` is the host's resolved stored
 * credentials (the name predates named credentials, which no longer belong to a user).
 */
export const modelCatalogScopeSchema = z.enum(['install', 'user']);
export type ModelCatalogScope = z.infer<typeof modelCatalogScopeSchema>;

/**
 * What a provider receives to list models, beside the env and signal that never cross the
 * plugin wire as data. For the `user` scope the host has already resolved the user's
 * credentials: `userCredentialEnvKeys` names the delivered keys in the env, and
 * `userCredentials` carries the credentials a provider authenticates from in memory.
 */
export const listModelsRequestSchema = z.object({
  scope: modelCatalogScopeSchema,
  assistantConfig: z.record(z.string(), z.json()).optional(),
  userCredentialEnvKeys: z.array(z.string()).readonly().optional(),
  userCredentials: z.array(userCredentialSchema).readonly().optional(),
});
export type ListModelsRequest = z.infer<typeof listModelsRequestSchema>;

/**
 * One model a connection offers. `reasoningLevels` are the provider's own reasoning or
 * effort values the model accepts, present only when the provider reports them.
 */
export const providerModelSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  reasoningLevels: z.array(z.string().min(1)).optional(),
});
export type ProviderModel = z.infer<typeof providerModelSchema>;

/**
 * A provider's answer to a model listing. `not_connected`: the scope has no connection.
 * `unsupported`: the provider cannot discover models. `failed`: the lookup did not
 * finish, with a reason that carries no secret. A failure is never an empty `models`.
 */
export const providerModelCatalogSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('models'), models: z.array(providerModelSchema) }),
  z.object({ state: z.literal('not_connected') }),
  z.object({ state: z.literal('unsupported') }),
  z.object({ state: z.literal('failed'), reason: z.string().min(1) }),
]);
export type ProviderModelCatalog = z.infer<typeof providerModelCatalogSchema>;

/** The model a listing names `modelId` by; none unless the listing answered with models. */
export function findListedModel(
  catalog: ProviderModelCatalog | undefined,
  modelId: string
): ProviderModel | undefined {
  if (catalog?.state !== 'models') return undefined;
  const id = modelId.trim();
  return catalog.models.find(model => model.id === id);
}

/**
 * The ladder rungs a listed model accepts: `ladder` narrowed to the model's reported
 * `reasoningLevels`. A model not listed, or listed without levels (absent or empty), keeps
 * the whole ladder: only a model that reports its levels can rule a rung out. A reported
 * level off the ladder (a provider-native one such as Pi's `off`) is dropped, since tier
 * and alias `effort` take only rungs.
 */
export function offeredEffortLevels(
  ladder: readonly EffortRung[],
  model: ProviderModel | undefined
): readonly EffortRung[] {
  const levels = model?.reasoningLevels;
  if (levels === undefined || levels.length === 0) return ladder;
  return ladder.filter(level => levels.includes(level));
}
