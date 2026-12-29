/**
 * An error whose message names a repair also holds it as `fixes`, each one command or
 * instruction, and builds the message from that value. `archon doctor --json` reports `fixes`,
 * so a reader never cuts the repair out of the text. An error class of its own declares the same
 * field; this is for a plain `Error`.
 */
export function errorWithFixes(
  message: string,
  fixes: readonly string[]
): Error & { readonly fixes: readonly string[] } {
  return Object.assign(new Error(message), { fixes });
}
