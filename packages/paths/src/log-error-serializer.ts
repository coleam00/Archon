const DROPPED_FIELDS = new Set(['payload', 'requestBody', 'request', 'detail', 'client']);

function isErrorLike(value: unknown): value is Error {
  return (
    typeof value === 'object' &&
    value !== null &&
    'message' in value &&
    typeof value.message === 'string'
  );
}

/** `error` and the errors that caused it, outermost first; a cycle ends the list. */
function causeChain(error: Error): Error[] {
  const chain = new Set<Error>();
  for (let next: unknown = error; isErrorLike(next) && !chain.has(next); next = next.cause) {
    chain.add(next);
  }
  return [...chain];
}

/**
 * An error's message and its causes' messages, outermost first, as one text. A wrapper that
 * already quotes its cause at its end does not have the cause repeated after it.
 */
export function joinCauseMessages(messages: readonly string[]): string {
  return messages
    .filter((message, index) => index === 0 || !messages[index - 1]?.endsWith(message))
    .join(': ');
}

/**
 * Vendor SDK errors carry the request that failed: grammy's `payload` (a chat id,
 * which is the user's id in a private chat, and the message text), discord.js's
 * `requestBody` (message content) and an HTTP client's `request` (headers and body).
 * pg constraint errors put the conflicting row values in `detail`, and pg-pool puts
 * the whole client on an idle-connection error as `client`: its host, user, database
 * and `secretKey`, the key that cancels its queries.
 * Generic handlers log these errors far from the code that threw them, so the logger
 * drops those fields for every `err` and each error inside it. Message, code and status
 * remain.
 *
 * The causes are joined into `message` and `stack`, and an error without a `code` gets the first
 * one a cause has: a wrapped database error is told apart by it. No other field of a cause is
 * copied. Anything that is not an error is returned as it is.
 */
export function serializeLoggedError(value: unknown): unknown {
  return serializeError(value, new Set());
}

/** `seen` ends a cycle of errors that hold each other. */
function serializeError(value: unknown, seen: Set<Error>): unknown {
  if (!isErrorLike(value)) return value;
  seen.add(value);
  const chain = causeChain(value);
  const serialized: Record<string, unknown> = {
    type: value.constructor?.name ?? value.name,
    message: joinCauseMessages(chain.map(error => error.message)),
    stack: chain.map(error => error.stack ?? '').join('\ncaused by: '),
  };
  if ('errors' in value && Array.isArray(value.errors)) {
    serialized.aggregateErrors = value.errors
      .filter(error => !seen.has(error))
      .map(error => serializeError(error, seen));
  }
  // Inherited fields too: some SDK errors define theirs on the class.
  for (const key in value) {
    if (key in serialized || DROPPED_FIELDS.has(key)) continue;
    const field = (value as unknown as Record<string, unknown>)[key];
    // Already in `aggregateErrors`, where each error lost the fields above.
    if (key === 'errors' && Array.isArray(field)) continue;
    if (!isErrorLike(field)) serialized[key] = field;
    // A cause is already in the message and the stack.
    else if (key !== 'cause' && !seen.has(field)) serialized[key] = serializeError(field, seen);
  }
  serialized.code ??= chain
    .map(error => ('code' in error ? error.code : undefined))
    .find(code => code !== undefined);
  return serialized;
}
