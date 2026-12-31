/**
 * `clock` of a trigger file: the times of day a binding starts at, in one time zone. The
 * process that watches events starts each time once (`clock-pass` in core), and
 * `clock-times` there decides which instants a rule names.
 */
import { z } from 'zod';

/** The days of the week in ISO order: Monday is day 1. */
export const CLOCK_WEEKDAYS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;

const listOf = <T extends z.ZodType<string>>(entry: T) =>
  z
    .array(entry)
    .min(1)
    .refine(entries => new Set(entries).size === entries.length, 'names one twice');

const timeOfDaySchema = z
  .string()
  .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, 'must be a time as "HH:MM", such as "08:00"');

/** An offset such as `+01:00` is no zone: it would ignore the clock changes. */
function isTimeZoneName(name: string): boolean {
  if (/^[+-]/.test(name)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

export const clockTriggerSchema = z
  .object({
    at: z.union([timeOfDaySchema, listOf(timeOfDaySchema)], {
      error: 'must be a time as "HH:MM", such as "08:00", or a list of different ones',
    }),
    days: z.union(
      [
        z.enum(['daily', 'weekdays']),
        listOf(z.enum(CLOCK_WEEKDAYS)),
        z
          .object({ monthDay: z.union([z.number().int().min(1).max(28), z.literal('last')]) })
          .strict(),
      ],
      {
        error:
          'must be "daily", "weekdays", a list of different weekdays such as ["monday"], or { "monthDay": 1 to 28 or "last" }',
      }
    ),
    timeZone: z
      .string()
      .refine(isTimeZoneName, 'must be an IANA time zone name, such as "Europe/Stockholm"'),
    /** The declared input that receives the scheduled time, such as `2026-12-29T08:00:00+01:00`. */
    input: z.string().min(1).optional(),
  })
  .strict();
export type ClockTrigger = z.infer<typeof clockTriggerSchema>;

/** A clock time is about no run and no item, so `clock` stands with nothing that needs one. */
export function refineClock(
  config: Partial<Record<'clock' | 'schedule' | 'on' | 'item' | 'order', unknown>>,
  context: z.RefinementCtx
): void {
  if (config.clock === undefined) return;
  const refusals = {
    schedule: 'A trigger has either a clock or a schedule, not both',
    on: 'A trigger has either a clock or on, not both',
    item: 'A clock binding maps no item: a time is about no item',
    order: 'A clock binding takes no orders: the clock starts it',
  } as const;
  for (const key of ['schedule', 'on', 'item', 'order'] as const)
    if (config[key] !== undefined)
      context.addIssue({ code: 'custom', message: refusals[key], path: [key] });
}

/**
 * A clock rule whose last time passed more than five minutes ago and has no start, as attention
 * lists it. `scheduledFor` is that time on the clock of `timeZone`, with its offset. A time from
 * before the rule was added or changed is never one.
 */
export const overdueClockRuleSchema = z.object({
  bindingId: z.string(),
  sourceInstanceId: z.string(),
  file: z.string(),
  workflow: z.string(),
  hostId: z.string(),
  scheduledFor: z.string(),
  timeZone: z.string(),
});
