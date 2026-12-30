/**
 * The decision the run form makes about declared workflow inputs (#2554).
 *
 * Kept out of the component so it is provable without a React DOM harness — the
 * console's existing convention (see `lib/recommended.ts`) is that the interesting
 * decision is a pure function and the component only renders it.
 */
import type { WorkflowInput } from '../primitives/workflow';

/**
 * The map to send: only inputs the user actually filled.
 *
 * An untouched optional field must be OMITTED, not sent as `''` — sending the empty
 * string would override the workflow's declared `default:` with nothing. The cost is
 * that the form cannot express a deliberate empty string; the CLI's `--input name=`
 * can, and that is the right trade for the common case.
 *
 * The input the message fills is left out: the message box holds it, and the engine refuses
 * a start that gives both.
 *
 * Values are sent verbatim (never trimmed) — leading or trailing whitespace can be
 * meaningful inside a value, even though it does not count as *filling* a field.
 */
export function collectSuppliedInputs(
  declared: readonly WorkflowInput[],
  values: Readonly<Record<string, string>>
): Record<string, string> {
  const supplied: Record<string, string> = {};
  for (const input of declared) {
    if (input.fromMessage) continue;
    const value = values[input.name] ?? '';
    if (value.trim().length > 0) supplied[input.name] = value;
  }
  return supplied;
}

/**
 * What the message box holds. `typed` is null until the box is filled by hand or by a link.
 * A re-run of a run that got the input directly, as a trigger gives it, has no message, so the
 * box shows the recorded value. A continuation's message is a new note, so its box starts empty.
 */
export function messageBoxValue(
  typed: string | null,
  messageInput: WorkflowInput | undefined,
  values: Readonly<Record<string, string>>,
  continuing: boolean
): string {
  if (typed !== null) return typed;
  return (messageInput && !continuing && values[messageInput.name]) || '';
}
