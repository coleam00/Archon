import { z } from 'zod';

const DATE = z.regexes.date.source.replace(/^\^|\$$/g, '');

/**
 * `z.iso.datetime` that takes a time without seconds, such as `2026-11-01T09:00Z`, as well.
 * zod's own requires them, but plugins may send that form and the CLI prints it, so a caller
 * copies it back. Use it wherever a time comes from outside Archon. Without `offset`, only a
 * UTC time ending in `Z` is valid.
 */
export function isoTime({
  offset = false,
  error,
}: {
  offset?: boolean;
  error?: string;
} = {}): z.ZodISODateTime {
  const zone = offset ? String.raw`(?:Z|([+-](?:[01]\d|2[0-3]):[0-5]\d))` : '(?:Z)';
  const time = String.raw`(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?`;
  return new z.ZodISODateTime({
    type: 'string',
    check: 'string_format',
    format: 'datetime',
    offset,
    local: false,
    precision: null,
    pattern: new RegExp(`^${DATE}T(?:${time}${zone})$`),
    ...(error === undefined ? {} : { error: () => error }),
  });
}
