/**
 * What an open transaction says about itself, keyed by the query function the adapter made for
 * it (one per transaction and per retry): a name for its diagnostics, and the
 * transaction-scoped PostgreSQL advisory locks it has taken. Taking a lock through here records
 * it, so a transaction holding it already sends nothing, and the PostgreSQL adapter's log of a
 * stalled transaction says what it was and which locks it held.
 */
type TransactionQuery = (sql: string, params?: unknown[]) => Promise<unknown>;

export type AdvisoryLockMode = 'shared' | 'exclusive';

interface TransactionNotes {
  name?: string;
  advisoryLocks: Map<number, AdvisoryLockMode>;
}

const notes = new WeakMap<TransactionQuery, TransactionNotes>();

function notesOf(query: TransactionQuery): TransactionNotes {
  let found = notes.get(query);
  if (found === undefined) {
    found = { advisoryLocks: new Map() };
    notes.set(query, found);
  }
  return found;
}

/** Name the transaction in its diagnostics, such as `admission.drain`. */
export function nameTransaction(query: TransactionQuery, name: string): void {
  notesOf(query).name = name;
}

/**
 * Take advisory lock `key` for the rest of the transaction, unless it already holds it as
 * strongly. Advisory locks do not upgrade, and exclusive after shared deadlocks with another
 * holder doing the same, so that request throws.
 */
export async function takeAdvisoryXactLock(
  query: TransactionQuery,
  key: number,
  mode: AdvisoryLockMode
): Promise<void> {
  const locks = notesOf(query).advisoryLocks;
  const current = locks.get(key);
  if (current === 'exclusive' || current === mode) return;
  if (current === 'shared')
    throw new Error(
      `Advisory lock ${String(key)} is held shared in this transaction; it cannot upgrade`
    );
  await query(`SELECT pg_advisory_xact_lock${mode === 'shared' ? '_shared' : ''}(${String(key)})`);
  locks.set(key, mode);
}

/** Record that a rollback to a savepoint taken before `key` was locked released it. */
export function forgetAdvisoryXactLock(query: TransactionQuery, key: number): void {
  notes.get(query)?.advisoryLocks.delete(key);
}

/** The transaction's name, and its advisory locks as `key:mode`. */
export function transactionNotes(query: TransactionQuery): {
  name?: string;
  advisoryLocks: string[];
} {
  const found = notes.get(query);
  return {
    ...(found?.name ? { name: found.name } : {}),
    advisoryLocks: [...(found?.advisoryLocks ?? [])].map(([key, mode]) => `${String(key)}:${mode}`),
  };
}
