/**
 * The text of a failure, as a run records and shows it. Archon's messages can quote a value a
 * node returned, and that value can be a secret of the run.
 */
import { redactBoundSecrets } from '@archon/paths/credential-redaction';

/**
 * `text` with the secrets of the run it is about masked, which `executeDagWorkflow` binds. What
 * a process printed was masked in full, whatever the length of the secret, where it was captured.
 */
export function maskFailureText(text: string): string {
  return redactBoundSecrets(text);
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
