/**
 * Zod schemas for the per-user AI-preferences endpoints (Phase 3) —
 * personal model tiers, `@custom` aliases, and default assistant under
 * `/api/auth/me/ai-prefs*`. Identity-gated (requireWebUser) but NOT
 * secret-bearing: model names aren't credentials.
 */
import { z } from '@hono/zod-openapi';
import { droppedUserAiPrefsSchema } from '@archon/core/schemas/dropped-user-ai-prefs';
import { storedAiPrefProblemSchema } from '@archon/core/schemas/stored-ai-pref-problem';
import { nullableTierEntrySchema, tierEntrySchema, tierFields } from './config.schemas';

/**
 * An alias entry — same shape as a tier entry ({ provider, model, effort? }).
 */
export const aliasEntrySchema = tierEntrySchema;

const userTiersSchema = z.object(tierFields(tierEntrySchema.optional())).openapi('UserTiersConfig');

/** The user's stored prefs (raw layer, not merged): the PATCH default response. */
export const userAiPrefsResponseSchema = z
  .object({
    tiers: userTiersSchema.optional(),
    aliases: z.record(z.string(), aliasEntrySchema).optional(),
    defaultProvider: z.string().optional(),
    defaultModel: z.string().optional(),
  })
  .openapi('UserAiPrefs');

// The two responses below are built from the shape because extending a registered schema
// generates an `allOf`.

/**
 * GET /api/auth/me/ai-prefs response: the stored prefs, and each one that cannot be used,
 * with no `problems` when all can.
 */
export const userAiPrefsWithProblemsResponseSchema = z
  .object({
    ...userAiPrefsResponseSchema.shape,
    problems: z.array(storedAiPrefProblemSchema.meta({ id: 'UserAiPrefProblem' })).optional(),
  })
  .openapi('UserAiPrefsWithProblems');

/**
 * PATCH tiers and aliases response: the updated prefs, and the stored entries the write
 * removed besides those the request names.
 */
export const updatedUserAiPrefsResponseSchema = z
  .object({
    ...userAiPrefsResponseSchema.shape,
    dropped: droppedUserAiPrefsSchema.optional(),
  })
  .openapi('UpdatedUserAiPrefs');

export type UpdatedUserAiPrefsResponse = z.infer<typeof updatedUserAiPrefsResponseSchema>;

/** PATCH /api/auth/me/ai-prefs/tiers body — per-key merge; `null` unsets that tier. */
export const updateUserTiersBodySchema = z
  .object({
    tiers: z.object(tierFields(nullableTierEntrySchema.optional())),
  })
  .openapi('UpdateUserTiersBody');

/** PATCH /api/auth/me/ai-prefs/aliases body — per-key merge; `null` unsets that alias. */
export const updateUserAliasesBodySchema = z
  .object({
    aliases: z.record(z.string(), nullableTierEntrySchema),
  })
  .openapi('UpdateUserAliasesBody');

/**
 * PATCH /api/auth/me/ai-prefs/default body — sets the per-user default
 * assistant + default CHAT model ATOMICALLY. `provider: null` clears both;
 * `model` omitted or `null` clears any model pin (a pin is only meaningful
 * for the provider it was set with, so it never survives a provider write).
 * `model` with a `null` provider is rejected (400).
 */
export const updateUserDefaultBodySchema = z
  .object({
    provider: z.string().min(1).nullable(),
    model: z.string().min(1).nullable().optional(),
  })
  .openapi('UpdateUserDefaultBody');
