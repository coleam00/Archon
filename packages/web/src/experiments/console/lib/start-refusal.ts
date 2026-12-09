import { HttpError } from './http';

/**
 * The required inputs a refused start had no value for (`missing_inputs`), read from the
 * refusal's typed field so a form can mark them; undefined for any other failure.
 */
export function missingInputsOf(err: unknown): readonly string[] | undefined {
  if (!(err instanceof HttpError)) return undefined;
  const body = err.serverBody;
  if (typeof body !== 'object' || body === null || !('refusal' in body)) return undefined;
  const refusal: unknown = body.refusal;
  if (typeof refusal !== 'object' || refusal === null || !('kind' in refusal)) return undefined;
  if (refusal.kind !== 'missing_inputs' || !('inputs' in refusal)) return undefined;
  return Array.isArray(refusal.inputs)
    ? refusal.inputs.filter((name): name is string => typeof name === 'string')
    : undefined;
}

/**
 * What the card shows for a start that failed: for required inputs the engine found empty
 * (`missing_inputs`), a short note and the fields to mark; for anything else, the server's text.
 */
export function startFailure(err: unknown): { message: string; missing: readonly string[] } {
  const missing = missingInputsOf(err) ?? [];
  if (missing.length > 0)
    return {
      message: `${missing.length === 1 ? 'A required input is' : 'Required inputs are'} empty.`,
      missing,
    };
  const message =
    err instanceof HttpError
      ? (err.serverError && [err.serverError, err.serverDetail].filter(Boolean).join(': ')) ||
        err.bodySnippet ||
        err.message
      : err instanceof Error
        ? err.message
        : 'Failed to start run.';
  return { message, missing: [] };
}
