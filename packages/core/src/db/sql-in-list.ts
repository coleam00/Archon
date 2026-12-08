/**
 * Pushes each value onto `params` and returns its `$n` placeholders for an `IN (...)` list.
 * Numbering comes from the push, so a placeholder always names its own value. Push the
 * statement's fixed params before calling, and take any later index from `params.push()`.
 * Callers handle an empty list themselves: PostgreSQL rejects `IN ()`, and SQLite accepts it
 * and matches nothing.
 */
export function sqlInList(params: unknown[], values: readonly unknown[]): string {
  return values.map(value => `$${String(params.push(value))}`).join(', ');
}
