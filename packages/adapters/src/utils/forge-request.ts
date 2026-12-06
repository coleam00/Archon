/**
 * A forge REST call that failed. `status` is the HTTP status of the response, or
 * `null` when no response arrived (connection refused or reset, DNS failure).
 * Callers decide from `status`; the message is evidence for logs only.
 */
export class ForgeHttpError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'ForgeHttpError';
  }
}

/** Rate limiting and gateway failures; every other status is the answer. */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);

/** The one rule for whether a failed forge request may be retried. */
export function isRetryableForgeStatus(status: number | null): boolean {
  return status === null || RETRYABLE_STATUSES.has(status);
}

/**
 * One `fetch` to a forge that resolves only with a 2xx response. Any other outcome
 * throws a `ForgeHttpError` carrying the status (null when no response arrived),
 * so callers never classify a failure from its message.
 */
export async function forgeFetch(
  url: string,
  init: RequestInit,
  describe: string
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new ForgeHttpError(`${describe}: no response (${reason})`, null, { cause });
  }
  if (!response.ok) {
    const text = await response.text();
    throw new ForgeHttpError(
      `${describe}: ${String(response.status)} ${response.statusText} - ${text}`,
      response.status
    );
  }
  return response;
}
