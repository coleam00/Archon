/// <reference lib="esnext.temporal" />
import { isTimeZoneName } from '@archon/workflows/schemas/clock-trigger';
import type { ClientBase, Pool, PoolClient } from 'pg';

/**
 * Report each connection PostgreSQL drops, once, and keep the drop from ending the process: an
 * `error` event nobody listens for is an uncaught exception. pg-pool reports a drop on the pool
 * only while the connection is idle, because it takes its own listener off a client at checkout.
 * So each client gets a listener for its whole life. One drop can emit several errors, on the
 * client and on the pool. pg-pool discards the dead client itself, so the next checkout opens a
 * new connection.
 *
 * Every production `Pool` needs this, called before its first checkout. Log the error only as
 * `err`: pg-pool attaches the client, which holds credentials, and the `err` serializer drops it.
 */
export function onDroppedConnection(pool: Pool, report: (err: Error) => void): void {
  const dropped = new WeakSet<PoolClient>();
  const onError = (err: Error, client: PoolClient): void => {
    if (dropped.has(client)) return;
    dropped.add(client);
    report(err);
  };
  pool.on('error', onError);
  pool.on('connect', client => {
    client.on('error', err => {
      onError(err, client);
    });
  });
}

/** The type id of `timestamp` without a time zone. */
const TIMESTAMP_TYPE = 1114;

/**
 * Read this connection's `TIMESTAMP` values in the session's time zone, as `Date`s. PostgreSQL
 * stored their `NOW()` as that zone's wall clock, and the driver would read it in this process's
 * zone. A local time that comes twice reads as the first.
 *
 * Refuses a session zone Temporal does not read as PostgreSQL does: every time would be wrong.
 */
export async function readZonelessInSessionZone(client: ClientBase): Promise<void> {
  const { rows } = await client.query<{ TimeZone: string }>('SHOW TimeZone');
  const zone = rows[0].TimeZone;
  // Temporal would take an offset such as `+02:00`, but as east of Greenwich; PostgreSQL means west.
  if (!isTimeZoneName(zone)) {
    throw new Error(
      `Archon cannot read times in the PostgreSQL session time zone "${zone}": it needs a named ` +
        'zone, such as Etc/UTC or Europe/Helsinki. Run ' +
        "ALTER ROLE <role> SET timezone = '<name>'; for the role in DATABASE_URL, with the zone " +
        `whose clock "${zone}" follows today, so that stored times keep their meaning. ` +
        "Mind the sign: PostgreSQL's +02:00 is two hours west of Greenwich, which is Etc/GMT+2, " +
        'and <+02>-02 is two hours east, which is Etc/GMT-2.'
    );
  }
  const read = (value: string): Date =>
    new Date(Temporal.PlainDateTime.from(value).toZonedDateTime(zone).epochMilliseconds);
  client.setTypeParser(TIMESTAMP_TYPE, read);
}
