/**
 * One plain line to the operator about a failure that is only logged.
 *
 * A CLI command that answers and ends writes no log records, so a failure that is neither
 * thrown nor returned to the command would go unseen. Call `tellOperator` beside that log
 * call, never instead of it: in a server, a watch or a run owner nothing listens here, and the
 * log is the only trace.
 */
import { redactBoundSecrets, redactCredentialText } from './credential-redaction';

let output: ((text: string) => void) | undefined;
const told = new Set<string>();

/**
 * Chooses where `tellOperator` prints; `undefined` prints nowhere. The CLI's output policy sets
 * it for each invocation, which starts with nothing printed yet.
 */
export function setOperatorOutput(print: ((text: string) => void) | undefined): void {
  output = print;
  told.clear();
}

/**
 * Tells the operator what did not work and what that means for them, with the cause. Secrets
 * are masked as in a log line. The same text prints once, so a poll does not repeat it.
 */
export function tellOperator(text: string): void {
  if (output === undefined) return;
  const line = redactBoundSecrets(redactCredentialText(text));
  if (told.has(line)) return;
  told.add(line);
  output(line);
}
