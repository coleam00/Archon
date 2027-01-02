import { z } from 'zod';
import type { UserAiPrefsError } from '../base-ai-profile';
import { effortLevelSchema, rejectRetiredThinking } from './effort';

export const TIER_NAMES = ['small', 'medium', 'large'] as const;
export const tierNameSchema = z.enum(TIER_NAMES);
export type TierName = z.infer<typeof tierNameSchema>;

/**
 * A `model:` value: one ref, or a preference list of `@alias` refs ending in a tier or a
 * literal model id. The first alias the run's config defines wins; otherwise the final
 * entry does. The final entry always resolves, which is what lets a bundled workflow name
 * aliases an install may never configure (#3266).
 */
const modelRefListSchema = z
  .array(z.string().trim().min(1))
  .min(2, 'a model preference list needs at least one @alias and a final tier or model')
  .superRefine((refs, ctx) => {
    refs.forEach((ref, index) => {
      const last = index === refs.length - 1;
      if (last && ref.startsWith('@')) {
        ctx.addIssue({
          code: 'custom',
          path: [index],
          message: `the last entry of a model preference list must be a tier or a model id, not the alias '${ref}', so the list always resolves`,
        });
      } else if (!last && !ref.startsWith('@')) {
        ctx.addIssue({
          code: 'custom',
          path: [index],
          message: `'${ref}' can only be the last entry of a model preference list; entries before it must be @aliases`,
        });
      }
    });
  });
export const modelRefSchema = z.union([z.string(), modelRefListSchema]);
export type WorkflowModelRef = z.infer<typeof modelRefSchema>;

const modelAliasPresetObjectSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  effort: effortLevelSchema.optional(),
});
export const modelAliasPresetSchema = z.preprocess(
  rejectRetiredThinking,
  modelAliasPresetObjectSchema
);
const runModelAliasPresetObjectSchema = modelAliasPresetObjectSchema.extend({
  model: z.string().trim().min(1),
});
/** A run's tier or alias binding as an operator gives it: an unknown key is refused. */
const runModelAliasPresetSchema = z.preprocess(
  rejectRetiredThinking,
  runModelAliasPresetObjectSchema.strict()
);
/**
 * The same binding as a run records it. Another binary may read the record back, so a key
 * this one does not know is dropped, not refused.
 */
const recordedRunModelAliasPresetSchema = z.preprocess(
  rejectRetiredThinking,
  runModelAliasPresetObjectSchema
);

export type ModelAliasPreset = z.infer<typeof modelAliasPresetSchema>;
export type RawAliasEntry = z.infer<typeof modelAliasPresetSchema>;

export const rawAliasesConfigSchema = z.record(z.string(), modelAliasPresetSchema);
const runAliasNameSchema = z
  .string()
  .refine(name => name.startsWith('@'), 'run alias names must start with @');
export const runAliasesConfigSchema = z.record(runAliasNameSchema, runModelAliasPresetSchema);
export const rawTiersConfigSchema = z.partialRecord(tierNameSchema, modelAliasPresetSchema);
export const runTiersConfigSchema = z.partialRecord(tierNameSchema, runModelAliasPresetSchema);

export type RawAliasesConfig = z.infer<typeof rawAliasesConfigSchema>;
export type RawTiersConfig = z.infer<typeof rawTiersConfigSchema>;

/**
 * The sparse transport shape one invocation accepts: `--model <tier|@alias>=<spec>`, already
 * validated for name shape by its parser. Values stay raw specs, because a spec names a
 * provider and model the install resolves at start, not at the moment it was typed.
 *
 * This shape is stored with a start and read back by another binary, so a key it does not
 * know is dropped, not refused: a later release may add one, and an older reader must still
 * prepare and inspect the start.
 */
export const runModelOverridesSchema = z.object({
  tiers: z.partialRecord(tierNameSchema, z.string().trim().min(1)).optional(),
  aliases: z.record(z.string().trim().min(1), z.string().trim().min(1)).optional(),
});
export type RunModelOverrides = z.infer<typeof runModelOverridesSchema>;

/** Recorded tier bindings: a tier this binary does not know is dropped, a known one checked. */
const recordedRunTiersSchema = z.preprocess(
  tiers =>
    tiers !== null && typeof tiers === 'object' && !Array.isArray(tiers)
      ? Object.fromEntries(
          Object.entries(tiers).filter(([name]) => tierNameSchema.safeParse(name).success)
        )
      : tiers,
  z.partialRecord(tierNameSchema, recordedRunModelAliasPresetSchema)
);

/**
 * The run-scoped bindings a run records with it. Like the record, they tolerate what a newer
 * binary may add: an unknown key in a binding or here, or a tier name, is dropped.
 */
export const resolvedRunModelOverridesSchema = z.object({
  tiers: recordedRunTiersSchema.optional(),
  aliases: z.record(runAliasNameSchema, recordedRunModelAliasPresetSchema).optional(),
});

export type ResolvedRunModelOverrides = z.infer<typeof resolvedRunModelOverridesSchema>;

/** The layers that can bind a tier or `@alias`, lowest first (`buildAiProfile`). */
export const MODEL_BINDING_LAYERS = ['built-in', 'install', 'project', 'user', 'run'] as const;
export const modelBindingLayerSchema = z.enum(MODEL_BINDING_LAYERS);
export type ModelBindingLayer = z.infer<typeof modelBindingLayerSchema>;

export const resolvedAiProfileSchema = z.object({
  defaultProvider: z.string().optional(),
  aliases: rawAliasesConfigSchema,
});

export type ResolvedAiProfile = z.infer<typeof resolvedAiProfileSchema> & {
  /**
   * Set when the user's preferences could not be used. `aliases` then holds only bindings
   * above the user's, and looking up any other name throws this. In memory only: the
   * schema drops it when a profile is recorded.
   */
  readonly userPrefsError?: UserAiPrefsError;
  /**
   * The names the user's preferences bind to something that cannot be used; looking one up
   * throws its error. In memory only, as above, so a recorded profile keeps a tier or alias
   * binding itself. A tier left to an unusable default has no binding in `aliases`.
   */
  readonly unusableUserBindings?: Readonly<Record<string, UserAiPrefsError>>;
  /**
   * The layer that bound each name in `aliases`. In memory only, as above: a profile restored
   * from a run's record has none.
   */
  readonly setBy?: Readonly<Record<string, ModelBindingLayer>>;
};

export const runModelBindingsMetadataSchema = z.object({
  overrides: resolvedRunModelOverridesSchema,
  effective: resolvedAiProfileSchema,
});

export type RunModelBindingsMetadata = z.infer<typeof runModelBindingsMetadataSchema>;
