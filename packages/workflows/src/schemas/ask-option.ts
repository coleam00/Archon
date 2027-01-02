/**
 * An ask's option, and what a workflow declares about every ask it leaves (`returns.options`,
 * `returns.names`, `returns.other`, `returns.deadline_ms`). Apart from `schemas/item-ask.ts` so the workflow schema
 * can declare them without importing the ask's run and store types, which import it back.
 */
import { z } from 'zod';
import { MAX_DURABLE_WAIT_MS } from './durable-wait';
import {
  attentionOptionSchema,
  EXPIRED_ATTENTION_DECISION,
  OTHER_ATTENTION_OPTION,
} from './wait-node';

// Every property of the shape is required, so a provider in OpenAI strict mode (Codex),
// which refuses an optional property, takes it as it is. A list that may be empty stands
// in for an optional one, a nullable value (the recommendation) stands in for an absent
// one, and the wait's optional `label` and `confidence` are left out.
export const askOptionSchema = attentionOptionSchema
  .pick({ id: true, does: true })
  .extend({
    id: attentionOptionSchema.shape.id.describe(
      "The option's id: kebab-case, one token (e.g. 'keep-the-flag'). The answer names it."
    ),
    does: z
      .string()
      .min(1)
      .describe('What choosing this option does: the change or action that follows from it.'),
    cost: z
      .string()
      .min(1)
      .describe('What this option costs: what is given up, what breaks, what has to follow.'),
  })
  .describe('One real choice. An option nobody would pick is not an option.');

/**
 * What an ask nobody answered before its deadline chose: the engine's answer, which no ask
 * offers (`offeredAskOptions`), so no operator can choose it.
 */
export const EXPIRED_ASK_OPTION = {
  id: EXPIRED_ATTENTION_DECISION,
  does: 'Nobody answered before the deadline.',
} as const;

/** Why `id` cannot be an option of an ask that has a deadline, or undefined when it can. */
export function expiredIdProblem(id: string): string | undefined {
  return id === EXPIRED_ASK_OPTION.id
    ? `'${id}' is reserved for the answer Archon gives at the deadline; remove this option`
    : undefined;
}

/** Why a list of options cannot be one ask's options, under `path`: a reserved or repeated id. */
export function refineOptionIds(
  options: readonly { id: string }[],
  ctx: z.RefinementCtx,
  path: readonly PropertyKey[]
): void {
  const seen = new Set<string>();
  for (const [index, option] of options.entries()) {
    if (option.id === OTHER_ATTENTION_OPTION.id)
      ctx.addIssue({
        code: 'custom',
        path: [...path, index, 'id'],
        message: `'${OTHER_ATTENTION_OPTION.id}' is reserved for an answer in the operator's own words; remove this option`,
      });
    else if (seen.has(option.id))
      ctx.addIssue({
        code: 'custom',
        path: [...path, index, 'id'],
        message: `'${option.id}' is declared more than once`,
      });
    seen.add(option.id);
  }
}

/**
 * An option as a workflow declares it (`returns.options`): the model's shape plus `label`,
 * the short words a person reads where the option is shown or was chosen. The label is the
 * author's, never the model's, so `askOptionSchema`, the shape the model writes, stays
 * without it for OpenAI strict mode.
 */
const declaredAskOptionSchema = askOptionSchema.extend({
  label: z.string().trim().min(1).max(80).optional(),
});
export type DeclaredAskOption = z.infer<typeof declaredAskOptionSchema>;

/**
 * The options a workflow declares for every ask it leaves (`returns.options`): at least
 * two, no id twice, and not the reserved `other`, which only the engine offers.
 */
const declaredAskOptionsSchema = z
  .array(declaredAskOptionSchema)
  .min(2)
  .superRefine((options, ctx) => refineOptionIds(options, ctx, []));

/** A list of the names a workflow's asks may carry (`returns.names`): at least one, none twice. */
const askNameListSchema = z
  .array(attentionOptionSchema.shape.id)
  .min(1)
  .superRefine((names, ctx) => {
    for (const [index, name] of names.entries())
      if (names.indexOf(name) !== index)
        ctx.addIssue({
          code: 'custom',
          path: [index],
          message: `'${name}' is declared more than once`,
        });
  });

/** The keys of `returns:` that say what every ask of the workflow is, with `returns.asks`. */
export const askDeclarationFields = {
  /**
   * The one set of options every ask of the workflow offers. An answer's option id routes
   * what starts next, so the workflow owns the ids, what each does and what it costs; the
   * model writes no options and recommends a declared id or none (`schemas/item-ask.ts`).
   * Without it, each ask carries the options the model wrote.
   */
  options: declaredAskOptionsSchema.optional(),
  /**
   * Each ask of the workflow carries a name, or null for none; a name is on at most one ask of
   * a run. The stage that reads the answers finds one by its name, whatever the question says.
   * A list holds the names an ask may carry. `true` lets the run choose each name, for asks
   * about things known only at run time, such as one per package.
   */
  names: z.union([z.literal(true), askNameListSchema]).optional(),
  /**
   * `false`, with `options`: the declared options are the only answers, so no ask offers the
   * reserved `other`.
   */
  other: z.boolean().optional(),
  /**
   * How long the asks a run leaves stay open. At the deadline the engine answers those still
   * open with `EXPIRED_ASK_OPTION`, whose id no option may then take.
   */
  deadline_ms: z.number().int().positive().max(MAX_DURABLE_WAIT_MS).optional(),
};

/** What a workflow declares about its asks; a workflow's `result` is one. */
export type AskDeclaration = z.infer<z.ZodObject<typeof askDeclarationFields>>;

/**
 * Whether an ask offers the reserved `other`, read from the workflow's declaration or from
 * the stored ask, which carries it: it does unless the workflow closed it.
 */
export function askOffersOther({ other }: { readonly other?: boolean }): boolean {
  return other !== false;
}

/** The options an answer may choose: an ask's own, then the reserved `other` unless closed. */
export function offeredAskOptions<Option extends { id: string }>(ask: {
  readonly options: readonly Option[];
  readonly other?: boolean;
}): (Option | typeof OTHER_ATTENTION_OPTION)[] {
  return askOffersOther(ask) ? [...ask.options, OTHER_ATTENTION_OPTION] : [...ask.options];
}

/**
 * The ids an answer to an ask of this workflow can carry: those it offers and, with a
 * deadline, the engine's own. Null when the workflow declares no options (its asks write
 * their own).
 */
export function possibleAnswerIds(declaration: AskDeclaration = {}): string[] | null {
  const { options, other, deadline_ms } = declaration;
  if (options === undefined) return null;
  return [
    ...offeredAskOptions({ options, other }).map(({ id }) => id),
    ...(deadline_ms === undefined ? [] : [EXPIRED_ASK_OPTION.id]),
  ];
}

/**
 * The options every ask of a stage offers, as the pack graph serves them: its declared
 * `returns.options` in order, each with its `label` when it declares one, then the reserved
 * `other`, labelled by the engine, unless the stage closed it. Null when the stage declares
 * no options (its asks write their own).
 */
export const stageAskOptionsSchema = z
  .array(
    z.object({
      id: z.string(),
      label: z.string().optional(),
      does: z.string().optional(),
      cost: z.string().optional(),
    })
  )
  .nullable();

export function stageAskOptions({
  options,
  other,
}: AskDeclaration = {}): z.infer<typeof stageAskOptionsSchema> {
  if (options === undefined) return null;
  return offeredAskOptions({ options, other }).map(option => ({ ...option }));
}
