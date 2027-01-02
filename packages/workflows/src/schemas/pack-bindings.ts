/**
 * Pack bindings: the trigger bindings a pack recommends, declared once under `bindings:`
 * in its `.pack/pack.yaml`.
 *
 * A declaration starts nothing. `archon pack bindings` turns it into binding files for one
 * repository, written to `--out`. The operator registers every file; a clock, run-ended or
 * asks-settled file, and a fire-only one with `order`, is registered by copying it into the
 * triggers directory, where it is active at once. The declaration holds what the pack knows (the workflow, what starts
 * it, how starts may overlap, its inputs, the item a start is on); the operator supplies
 * what only the install knows (the repository, the host, the run-as user, the checkout).
 */
import { z } from 'zod';
import { jsonValueSchema } from '../output-ref';
import {
  asksSettledInputSourceSchema,
  endedItemKeySourceSchema,
  linkedEntrySourceSchema,
} from './binding-input-source';
import {
  clockMonthDaySchema,
  type ClockTrigger,
  clockTriggerSchema,
  clockWeekdaysSchema,
} from './clock-trigger';
import { orderEntrySchema, refineOrder } from './order-entry';
import {
  asksSettledTriggerSchema,
  bindingWakeSchema,
  itemMappingSchema,
  linkedTakesNoCheckout,
  resourceStartBindingIntentSchema,
  resourceStartOverlapSchema,
  runEndedTriggerSchema,
  startLimitSchema,
} from './resource-start';

/** A binding id and a resource name both end up in a file name and a resource key. */
const BINDING_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const packBindingNameSchema = z
  .string()
  .regex(BINDING_NAME_PATTERN, 'must be lowercase letters, digits and hyphens');

/**
 * One launch input: literal text, a part of the operator's repository, the file written
 * for a sibling binding, (event bindings only) a field of the event, (event bindings with
 * `wake` only) the wait the event met, (run-ended and asks-settled bindings only) a part of
 * the run that ended or left the asks, as `on.runEnded.inputs` reads it, (event bindings
 * with `wake` only) one of the inputs of the run that left the met wait, (run-ended
 * bindings only) the key of the ended run's item, (linked run-ended bindings with `items`
 * only) a part of the started item's own entry, (asks-settled bindings only) the settled
 * answers, or (asks-settled, wake and non-linked run-ended bindings) every answer on the item.
 */
const packBindingInputSchema = z.union([
  z.string(),
  z.object({ repo: z.enum(['host', 'path']) }).strict(),
  z.object({ binding: packBindingNameSchema }).strict(),
  z.object({ event: z.string().min(1) }).strict(),
  z.object({ wait: z.literal(true) }).strict(),
  ...asksSettledInputSourceSchema.options,
  endedItemKeySourceSchema,
  linkedEntrySourceSchema,
]);
export type PackBindingInput = z.infer<typeof packBindingInputSchema>;

const bindingShape = {
  workflow: z.string().min(1),
  /** The resource's last segment; `resource_scope` supplies the rest. */
  resource: packBindingNameSchema,
  /** `host` for work that spans every repository on the host, so one resource guards it. */
  resource_scope: z.enum(['repo', 'host']).default('repo'),
  capacity: resourceStartBindingIntentSchema.shape.capacity,
  overlap: resourceStartOverlapSchema,
  isolation: resourceStartBindingIntentSchema.shape.launch.shape.isolation.default({
    kind: 'default',
  }),
  inputs: z.record(z.string().min(1), packBindingInputSchema).default({}),
  /**
   * How many times this binding may start its stage on one item. `reset_on`, a workflow of
   * this pack, starts the count again when a run of it completes on the item; without it
   * the count never resets by itself. Every file the binding is written as shares one count.
   */
  limit: z
    .object({
      starts: startLimitSchema.shape.starts,
      reset_on: z.string().min(1).optional(),
    })
    .strict()
    .optional(),
};

export const packTimerBindingSchema = z
  .object({
    ...bindingShape,
    schedule: z.object({ interval_seconds: z.number().int().positive() }).strict(),
  })
  .strict();

/**
 * Starts at times of day, as `clock` of a trigger file does. The pack names no time zone: the
 * install that registers the binding chooses it.
 */
export const packClockBindingSchema = z
  .object({
    ...bindingShape,
    clock: z
      .object({
        at: clockTriggerSchema.shape.at,
        days: z.union(
          [clockWeekdaysSchema, z.object({ month_day: clockMonthDaySchema }).strict()],
          {
            error:
              'must be daily, weekdays, a list of different weekdays such as [monday], or { month_day: 1 to 28 or last }',
          }
        ),
        input: clockTriggerSchema.shape.input,
      })
      .strict(),
  })
  .strict();

/** The engine picks the lane of a start on another run's checkout, so none is fixed here. */
const checkoutTakesDefaultIsolation = {
  check: (binding: {
    isolation: { kind: string };
    checkout?: string;
    run_ended?: { checkout?: string };
    asks_settled?: { checkout?: string };
    limit_used_up?: { checkout?: string };
    wake?: { checkout?: string };
  }): boolean =>
    (binding.checkout ??
      binding.run_ended?.checkout ??
      binding.asks_settled?.checkout ??
      binding.limit_used_up?.checkout ??
      binding.wake?.checkout) === undefined || binding.isolation.kind === 'default',
  message: {
    message: "with checkout, isolation must be left out: the engine picks the start's lane",
    path: ['isolation'],
  },
};

/**
 * `event` is the source plugin's selector without its `repository`, which the operator
 * supplies. Its vocabulary belongs to the plugin that reads the generated binding, so it
 * is checked there, when a binding is generated, and not restated here.
 */
export const packEventBindingSchema = z
  .object({
    ...bindingShape,
    event: z
      .record(z.string(), jsonValueSchema)
      .refine(event => !Object.hasOwn(event, 'repository'), {
        message: "must not name 'repository'; the operator supplies it",
      }),
    /** `field` is one of the source plugin's event fields, checked there like `event`. */
    item: itemMappingSchema.optional(),
    /**
     * Wake the open wait `wait` that a run of `workflow`, a workflow of this pack, left on an
     * item, when the event's field `about` holds exactly the value the wait names. When the
     * event names its subject, only a wait on the item `item` maps it to matches, or, with no
     * `item`, only a wait that names the same subject. `checkout: waiting-run` starts it in
     * the checkout the run that left the met wait recorded when it completed.
     */
    wake: z
      .object({
        workflow: z.string().min(1),
        wait: z.string().min(1),
        about: z.string().min(1),
        checkout: bindingWakeSchema.shape.checkout,
      })
      .strict()
      .optional(),
    /**
     * `pr-head` starts the stage in a read-only checkout of its own at the head of the pull
     * request the event is about, as the forge's `pr.head` reports it. The source plugin
     * checks that `event` matches only pull requests.
     */
    checkout: z.literal('pr-head').optional(),
  })
  .strict()
  .refine(checkoutTakesDefaultIsolation.check, checkoutTakesDefaultIsolation.message);

const runEndedOutcomeSchema = runEndedTriggerSchema.shape.outcome;
const asksSettledOptionSchema = asksSettledTriggerSchema.shape.option.unwrap();

/** One value, or a list of distinct ones; a trigger file holds one, so each is its own file. */
function oneOrDistinct<T extends z.ZodString>(value: T, plural: string) {
  return z.union([
    value,
    z
      .array(value)
      .min(1)
      .refine(values => new Set(values).size === values.length, {
        message: `${plural} must be distinct`,
      }),
  ]);
}

/**
 * Starts when a run of `run_ended.workflow`, a workflow of this pack, completes with one
 * of the outcomes on an item. A trigger file holds one outcome, so each listed outcome
 * is written as its own file. `checkout: ended-run` starts it in the checkout the run
 * left, as `on.runEnded.checkout` does. `linked` starts it on the items holding a link of
 * that kind to the ended run's item instead of on that item, as `on.runEnded.linked` does
 * (with `items`, only those the run names), and takes no `checkout`.
 */
export const packRunEndedBindingSchema = z
  .object({
    ...bindingShape,
    run_ended: z
      .object({
        workflow: z.string().min(1),
        outcome: oneOrDistinct(runEndedOutcomeSchema, 'outcomes'),
        checkout: runEndedTriggerSchema.shape.checkout,
        linked: runEndedTriggerSchema.shape.linked,
      })
      .strict()
      .refine(linkedTakesNoCheckout.check, linkedTakesNoCheckout.message),
  })
  .strict()
  .refine(checkoutTakesDefaultIsolation.check, checkoutTakesDefaultIsolation.message);

/**
 * Starts when the asks a run of `asks_settled.workflow`, a workflow of this pack, left on
 * an item are settled, as `on.asksSettled` does: `settled`, `option` and `checkout` read as
 * there. A trigger file holds one option, so each listed option is written as its own file.
 * `grants` names a binding of this pack with a `limit`: each start of this binding allows
 * that binding one more start on the item.
 */
export const packAsksSettledBindingSchema = z
  .object({
    ...bindingShape,
    grants: packBindingNameSchema.optional(),
    asks_settled: z
      .object({
        workflow: z.string().min(1),
        settled: asksSettledTriggerSchema.shape.settled,
        option: oneOrDistinct(asksSettledOptionSchema, 'options').optional(),
        checkout: asksSettledTriggerSchema.shape.checkout,
      })
      .strict()
      .refine(trigger => trigger.option === undefined || trigger.settled === 'answered', {
        message: 'option selects on an answer, so it takes settled: answered',
        path: ['option'],
      }),
  })
  .strict()
  .refine(checkoutTakesDefaultIsolation.check, checkoutTakesDefaultIsolation.message);

/**
 * Starts when a rule's start `limit` on an item is used up and its start is refused.
 * `checkout: ended-run` starts it in the checkout the causing run left, as `run_ended` does.
 */
export const packLimitUsedUpBindingSchema = z
  .object({
    ...bindingShape,
    limit_used_up: z
      .object({
        limit: startLimitSchema.shape.name,
        checkout: runEndedTriggerSchema.shape.checkout,
      })
      .strict(),
  })
  .strict()
  .refine(checkoutTakesDefaultIsolation.check, checkoutTakesDefaultIsolation.message);

/**
 * A binding nothing starts by itself: only a fire does (`archon trigger fire`, or `archon item
 * order` with `order`), from a run or an operator. It is its own strict shape, so a key of another
 * kind, such as `schedule:` or `event:`, that is present but invalid
 * is refused by its own schema and never read as fire-only.
 */
export const packFireBindingSchema = z
  .object({
    ...bindingShape,
    /** `field` is a key of the fire's `--inputs`, the only event a fire has. */
    item: itemMappingSchema.optional(),
    /** An operator orders an item through this binding (`order-entry`); needs `item`. */
    order: orderEntrySchema.optional(),
  })
  .strict()
  .superRefine(refineOrder);

export type PackTimerBinding = z.infer<typeof packTimerBindingSchema>;
export type PackClockBinding = z.infer<typeof packClockBindingSchema>;
export type PackEventBinding = z.infer<typeof packEventBindingSchema>;
export type PackFireBinding = z.infer<typeof packFireBindingSchema>;
export type PackRunEndedBinding = z.infer<typeof packRunEndedBindingSchema>;
export type PackAsksSettledBinding = z.infer<typeof packAsksSettledBindingSchema>;
export type PackLimitUsedUpBinding = z.infer<typeof packLimitUsedUpBindingSchema>;
export type PackBinding =
  | PackTimerBinding
  | PackClockBinding
  | PackEventBinding
  | PackRunEndedBinding
  | PackAsksSettledBinding
  | PackLimitUsedUpBinding
  | PackFireBinding;

/**
 * A binding with what starts it: a `timer`, a `clock`, an `event`, an ended run, settled asks,
 * a used-up limit, or only a `fire`.
 */
export type KindedPackBinding =
  | { kind: 'timer'; binding: PackTimerBinding }
  | { kind: 'clock'; binding: PackClockBinding }
  | { kind: 'event'; binding: PackEventBinding }
  | { kind: 'run_ended'; binding: PackRunEndedBinding }
  | { kind: 'asks_settled'; binding: PackAsksSettledBinding }
  | { kind: 'limit_used_up'; binding: PackLimitUsedUpBinding }
  | { kind: 'fire'; binding: PackFireBinding };
export type PackBindingKind = KindedPackBinding['kind'];

/** The kinds through which work enters a pack; the others follow a run of it. */
export const packEntryKindSchema = z.enum(['timer', 'clock', 'event', 'fire']);

/**
 * The outcomes a run-ended binding starts on, in declared order: one trigger file, one graph
 * arrow and one self-start check each.
 */
export function runEndedOutcomes({ outcome }: PackRunEndedBinding['run_ended']): string[] {
  return typeof outcome === 'string' ? [outcome] : outcome;
}

/**
 * The options an asks-settled binding starts on, in declared order: one trigger file and one
 * graph arrow each; `[undefined]` when it names none.
 */
export function asksSettledOptions({
  option,
}: PackAsksSettledBinding['asks_settled']): (string | undefined)[] {
  return option === undefined ? [undefined] : typeof option === 'string' ? [option] : option;
}

/** A binding's clock as its trigger file spells it, without the zone the install chooses. */
export function packClockOf({ clock }: PackClockBinding): Omit<ClockTrigger, 'timeZone'> {
  const { days } = clock;
  return {
    ...clock,
    days: typeof days === 'object' && 'month_day' in days ? { monthDay: days.month_day } : days,
  };
}

/** The one place a binding's kind is read off its shape. */
export function kindedPackBinding(binding: PackBinding): KindedPackBinding {
  if ('schedule' in binding) return { kind: 'timer', binding };
  if ('clock' in binding) return { kind: 'clock', binding };
  if ('event' in binding) return { kind: 'event', binding };
  if ('run_ended' in binding) return { kind: 'run_ended', binding };
  if ('asks_settled' in binding) return { kind: 'asks_settled', binding };
  if ('limit_used_up' in binding) return { kind: 'limit_used_up', binding };
  return { kind: 'fire', binding };
}

export function packBindingKind(binding: PackBinding): PackBindingKind {
  return kindedPackBinding(binding).kind;
}
