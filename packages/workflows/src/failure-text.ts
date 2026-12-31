/**
 * The text of a failure, as a run records and shows it. Archon's messages can quote a value a
 * node returned, and that value can be a secret of the run.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { MIN_PROCESS_SECRET_LENGTH, redactKnownSecrets } from '@archon/paths/credential-redaction';

/** Bound once where a run's nodes are executed, so no writer of a failure has to pass it. */
const runSecrets = new AsyncLocalStorage<readonly string[]>();

/**
 * Run `fn` with a run's `secrets` masked in every failure text recorded inside it. A sub-run
 * keeps its parent's too: its inputs can hold them.
 *
 * Only values of at least {@link MIN_PROCESS_SECRET_LENGTH} characters count, as in the log:
 * every stored project variable is a secret, and one set to `1` would hide each exit code in
 * Archon's own sentence. What a process printed was masked in full where it was captured.
 */
export function runWithFailureSecrets<T>(
  secrets: readonly string[],
  fn: () => Promise<T>
): Promise<T> {
  const own = secrets.filter(value => value.length >= MIN_PROCESS_SECRET_LENGTH);
  return runSecrets.run([...(runSecrets.getStore() ?? []), ...own], fn);
}

/** `text` with the secrets of the run it is about masked. */
export function maskFailureText(text: string): string {
  return redactKnownSecrets(text, runSecrets.getStore());
}

/**
 * A fan-out slot's outcome with its error masked. A slot that failed before it had a node
 * record of its own carries the raw text, and the fan-out stores it for later nodes to read.
 */
export function withMaskedError<O extends { error?: string }>(outcome: O): O {
  return outcome.error === undefined
    ? outcome
    : { ...outcome, error: maskFailureText(outcome.error) };
}
