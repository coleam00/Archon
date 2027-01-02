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
export function isTimeZoneName(name: string): boolean {
  if (/^[+-]/.test(name)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The forms of `days` that go by the day of the week. */
export const clockWeekdaysSchema = z.union([
  z.enum(['daily', 'weekdays']),
  listOf(z.enum(CLOCK_WEEKDAYS)),
]);

/** A day every month has, or its last one. */
export const clockMonthDaySchema = z.union([z.number().int().min(1).max(28), z.literal('last')]);

export const clockTriggerSchema = z
  .object({
    at: z.union([timeOfDaySchema, listOf(timeOfDaySchema)], {
      error: 'must be a time as "HH:MM", such as "08:00", or a list of different ones',
    }),
    days: z.union([clockWeekdaysSchema, z.object({ monthDay: clockMonthDaySchema }).strict()], {
      error:
        'must be "daily", "weekdays", a list of different weekdays such as ["monday"], or { "monthDay": 1 to 28 or "last" }',
    }),
    timeZone: z
      .string()
      .refine(isTimeZoneName, 'must be an IANA time zone name, such as "Europe/Stockholm"'),
    /** The declared input that receives the scheduled time, such as `2026-12-29T08:00:00+01:00`. */
    input: z.string().min(1).optional(),
  })
  .strict();
export type ClockTrigger = z.infer<typeof clockTriggerSchema>;

/**
 * `settings` of a clock rule's file: what this install chose over `clock`, each field winning
 * where it is present. It is kept apart so that a pack can go on changing its `clock`.
 */
export const clockSettingsSchema = clockTriggerSchema
  .pick({ at: true, days: true, timeZone: true })
  .partial();
export type ClockSettings = z.infer<typeof clockSettingsSchema>;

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
