import { redactCredentialValues } from '@archon/paths/credential-redaction';

export interface PublicMessageOptions extends ErrorOptions {
  /** See {@link PublicMessageError.publicMessage}. */
  publicMessage?: string;
}

/**
 * An error whose raiser says what may be shown about it in public. `message` stays the full
 * text for private surfaces and logs.
 */
export class PublicMessageError extends Error {
  /**
   * One or more full sentences shown where anyone can read them, such as a public GitHub
   * thread: no server path, no other project's name, no credential value. An error that
   * leaves it out is answered with a plain line; see `formatPublicFailure`.
   */
  readonly publicMessage?: string;

  constructor(message: string, { publicMessage, ...options }: PublicMessageOptions = {}) {
    super(message, options);
    this.name = 'PublicMessageError';
    this.publicMessage = publicMessage;
  }
}

/**
 * The reply to a failure on a thread anyone may read. It shows only what the raiser of the
 * error marked as public, else `failed`, the caller's sentence for the step that failed. The
 * error's `message` can name server paths, so it is left to the log.
 */
export function formatPublicFailure(error: Error, failed: string): string {
  const shown = (error instanceof PublicMessageError ? error.publicMessage : undefined) ?? failed;
  return `⚠️ ${redactCredentialValues(shown)} The server log has the details.`;
}
