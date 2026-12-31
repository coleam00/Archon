import { isoTime } from '@archon/provider-contract/iso-time';
import { z } from 'zod';

export const INSTANT_FORMS =
  'an ISO date or a time with an offset, such as 2026-10-01 or 2026-10-01T12:00:00Z';

/**
 * A moment as a caller writes it, parsed to the time it means. A date without a time is UTC
 * midnight. A time without an offset is refused: each reader would guess a different zone.
 */
export const instantSchema = z
  .union([z.iso.date(), isoTime({ offset: true })], { error: `must be ${INSTANT_FORMS}` })
  .transform(text => new Date(text));
