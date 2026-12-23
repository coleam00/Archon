import type { Pool, PoolClient } from 'pg';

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
