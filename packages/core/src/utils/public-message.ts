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

/** The part of a platform that says whether anyone may read what is sent to it. */
export interface PublicSurface {
  readonly capabilities?: { readonly publicThreads?: true };
}

/**
 * A reply core writes itself. Set `publicMessage` whenever `message` names a server path or
 * repeats an error's own words: unlike an error, a reply without one is shown as written.
 */
export interface ReplyText {
  message: string;
  publicMessage?: string;
}

/** The text of `reply` that `surface` may show. */
export function replyText(surface: PublicSurface, reply: ReplyText): string {
  return surface.capabilities?.publicThreads
    ? (reply.publicMessage ?? reply.message)
    : reply.message;
}

/** Several replies sent as one text. */
export function joinReplies(replies: readonly ReplyText[]): ReplyText {
  return {
    message: replies.map(reply => reply.message).join(' '),
    publicMessage: replies.map(reply => reply.publicMessage ?? reply.message).join(' '),
  };
}

/** The reply for a step that failed on a caught error, which the caller logs. */
export function failureReply(error: Error, failed: string): ReplyText {
  return {
    message: `${failed}: ${error.message}`,
    publicMessage: formatPublicFailure(error, `${failed}.`),
  };
}

/** A failure line for a thread anyone may read: `sentence`, masked, and where the rest is. */
export function publicFailureLine(sentence: string): string {
  return `⚠️ ${redactCredentialValues(sentence)} The server log has the details.`;
}

/**
 * The reply to a failure on a thread anyone may read. It shows only what the raiser of the
 * error marked as public, else `failed`, the caller's sentence for the step that failed. The
 * error's `message` can name server paths, so it is left to the log.
 */
export function formatPublicFailure(error: Error, failed: string): string {
  const shown = (error instanceof PublicMessageError ? error.publicMessage : undefined) ?? failed;
  return publicFailureLine(shown);
}
