import { HttpError } from './http';

/** The typed refusal an operation's failed request carries; undefined for any other failure. */
export function refusalOf(err: unknown): { code: unknown } | undefined {
  if (!(err instanceof HttpError)) return undefined;
  const body = err.serverBody;
  if (typeof body !== 'object' || body === null || !('refusal' in body)) return undefined;
  const refusal: unknown = body.refusal;
  return typeof refusal === 'object' && refusal !== null && 'code' in refusal ? refusal : undefined;
}

/**
 * The required inputs a refused start had no value for (`missing_inputs`), read from the
 * refusal's typed field so a form can mark them; undefined for any other failure.
 */
export function missingInputsOf(err: unknown): readonly string[] | undefined {
  const refusal = refusalOf(err);
  if (refusal?.code !== 'missing_inputs' || !('inputs' in refusal)) return undefined;
  return Array.isArray(refusal.inputs)
    ? refusal.inputs.filter((name): name is string => typeof name === 'string')
    : undefined;
}

/**
 * What the card shows for a start that failed: the server's text, and the fields to mark when
 * the engine found required inputs empty (`missing_inputs`).
 */
export function startFailure(err: unknown): { message: string; missing: readonly string[] } {
  const message =
    err instanceof HttpError
      ? (err.serverError && [err.serverError, err.serverDetail].filter(Boolean).join(': ')) ||
        err.bodySnippet ||
        err.message
      : err instanceof Error
        ? err.message
        : 'Failed to start run.';
  return { message, missing: missingInputsOf(err) ?? [] };
}
