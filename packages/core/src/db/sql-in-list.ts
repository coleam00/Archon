/**
 * Pushes each value onto `params` and returns its `$n` placeholders for an `IN (...)` list.
 * Numbering comes from the push, so a placeholder always names its own value. Push the
 * statement's fixed params before calling, and take any later index from `params.push()`.
 * Callers skip an empty list themselves: `IN ()` fails loudly on both dialects.
 */
export function sqlInList(params: unknown[], values: readonly unknown[]): string {
  return values.map(value => `$${String(params.push(value))}`).join(', ');
}
