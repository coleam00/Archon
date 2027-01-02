/**
 * The flags with which an install chooses when a clock rule starts: `--at`, `--days` and
 * `--time-zone` of `trigger set`, and `--time-zone` of `pack bindings`. They become the `settings`
 * of the rule's file, and its schema judges them.
 */
import {
  clockMonthDaySchema,
  type ClockSettings,
  clockSettingsSchema,
  clockWeekdaysSchema,
} from '@archon/workflows/schemas/clock-trigger';
import { UsageError } from '../utils/data-file';

export interface ClockFlags {
  at?: string;
  days?: string;
  timeZone?: string;
}

const entries = (text: string): string[] => text.split(',').map(entry => entry.trim());

function daysOf(text: string): unknown {
  if (clockWeekdaysSchema.safeParse(text).success) return text;
  const monthDay = /^\d+$/.test(text) ? Number(text) : text;
  return clockMonthDaySchema.safeParse(monthDay).success ? { monthDay } : entries(text);
}

/** What the flags choose, with only the fields that were given; a wrong value is a usage error. */
export function clockSettingsOf({ at, days, timeZone }: ClockFlags): ClockSettings {
  const times = at === undefined ? [] : entries(at);
  const read = clockSettingsSchema.safeParse({
    ...(at !== undefined && { at: times.length === 1 ? times[0] : times }),
    ...(days !== undefined && { days: daysOf(days) }),
    ...(timeZone !== undefined && { timeZone }),
  });
  if (read.success) return read.data;
  switch (read.error.issues[0]?.path[0]) {
    case 'at':
      throw new UsageError(
        `--at takes a time such as 07:30, or different ones separated by commas, not '${at ?? ''}'.`
      );
    case 'days':
      throw new UsageError(
        `--days takes daily, weekdays, different weekdays separated by commas such as monday,thursday, or a day of the month: 1 to 28 or last. It does not take '${days ?? ''}'.`
      );
    default:
      throw new UsageError(
        `--time-zone takes an IANA time zone name, such as Europe/Stockholm, not '${timeZone ?? ''}'.`
      );
  }
}
