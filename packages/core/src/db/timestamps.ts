/**
 * Shared timestamp reading for database rows. `toHydratedTimestamp` serves readers that
 * return a `Date`; `toIsoTimestamp` serves readers that return a string.
 *
 * SQLite stores a timestamp as TEXT. A column default writes it by `datetime('now')`
 * (UTC "YYYY-MM-DD HH:MM:SS", no zone marker), a writer that stamps through
 * `SqlDialect.timestamp` the same with ".SSS", and other code-stamped columns ISO 8601
 * with `Z`. JavaScript parses a zone-less string as LOCAL time, so re-anchor it to UTC
 * before converting. Postgres rows arrive as Dates of the right instant, also from a column
 * without a time zone (`readZonelessInSessionZone`), and pass through untouched, so a reader
 * that only knows a column as `Date | string` can call this without branching on dialect. The
 * regex trusts an already-zoned string and leaves its offset intact.
 *
 * A constant local offset cancels out of `end - start`, so the local-time
 * misread only shows in a duration when the offset changes between the two
 * reads — across a DST transition (#3271) — but it shifts every absolute
 * instant by the host offset.
 *
 * This is the inverse of how those columns are written for cutoff comparisons,
 * such as the inline `createdBefore.toISOString().replace('T', ' ').slice(0, 19)`
 * in findLatestByCodebaseAndWorkingPath (isolation-environments.ts). Hydrating on
 * read keeps comparisons like `environment.created_at <= run.started_at`
 * (#2747 adoption) UTC-correct on both dialects instead of drifting by the
 * host's UTC offset.
 */
export function toHydratedTimestamp(value: Date | string): Date {
  if (value instanceof Date) return value;
  const zoned = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(value);
  return new Date(zoned ? value : `${value.replace(' ', 'T')}Z`);
}

/**
 * A stored timestamp as ISO 8601 UTC (`YYYY-MM-DDTHH:MM:SS.sssZ`) on both dialects: the string
 * form of `toHydratedTimestamp`. A value that does not parse (only corrupt SQLite TEXT can) is
 * returned as stored, so a caller's schema rejects it or shows it, and it never throws an
 * unexplained RangeError. Null stays the caller's concern.
 */
export function toIsoTimestamp(value: Date | string): string {
  const time = toHydratedTimestamp(value);
  return Number.isNaN(time.getTime()) ? String(value) : time.toISOString();
}
