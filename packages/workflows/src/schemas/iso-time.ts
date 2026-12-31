import { z } from 'zod';

/**
 * An ISO time that may leave out its seconds. zod's `datetime` requires them, but the CLI
 * prints times without them and a caller copies those back, and a stored receipt may hold one.
 * `precision: -1` is zod's name for that form. Published as `format: date-time` rather than as
 * zod's generated pattern, which no provider needs to see.
 */
function isoTime(offset: boolean, message: string): z.ZodString {
  const accepted = z.union([z.iso.datetime({ offset }), z.iso.datetime({ offset, precision: -1 })]);
  return z
    .string()
    .refine(value => accepted.safeParse(value).success, message)
    .meta({ format: 'date-time' });
}

/** A time a caller gives, with an offset so that it names one instant. */
export const offsetTimeSchema = isoTime(
  true,
  'must be an ISO time with an offset, such as 2026-11-02T10:00:00Z'
);

/** A time in UTC, ending in `Z`. */
export const utcTimeSchema = isoTime(false, 'must be an ISO time in UTC');
