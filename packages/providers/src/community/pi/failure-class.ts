/**
 * The class of a failed Pi turn, read from the HTTP status at the start of its error message.
 *
 * Pi gives the event bridge no typed status: a failed `AssistantMessage` carries only
 * `stopReason` and `errorMessage`. pi-ai's `formatProviderError` writes the status it extracted
 * from the SDK error object at a fixed place at the start of that text, in one of two forms:
 * `"<status>: <body>"`, or `"<label> (<status>): <body>"` when the provider passes a label (the
 * Responses paths write `"<provider> API error (<status>): …"`). Only that leading status is
 * read, anchored at the start; the body is never searched, and the class comes from the shared
 * status table.
 *
 * A leading number is not always a status. `openai-completions` re-throws the provider's own
 * stream error text, and `openai-responses-shared` writes a `response.failed` event's
 * application error code first; with no status to extract, the formatter passes either text
 * through unchanged. Such text in one of the forms above reads as a status. Nothing separates
 * it from the formatter's output, so it is recorded here rather than guessed at.
 *
 * This read is the deliberate exception to "a token from provider output never decides a
 * retry", granted for this adapter alone (issue 6337). Delete this file and use the typed field
 * when https://github.com/earendil-works/pi/issues/11071 lands one.
 */
import type { ProviderFailureClass } from '@archon/provider-contract';
import { classOfHttpStatus } from '../../shared/failure';

/** `"<status>…"` or `"<label> error (<status>): …"`, both anchored at the start. */
const LEADING_HTTP_STATUS = /^(?:(\d{3})\b|[^():\n]+ error \((\d{3})\): )/;

export function failureClassFromMessage(message: string | undefined): ProviderFailureClass {
  const match = LEADING_HTTP_STATUS.exec(message ?? '');
  if (!match) return 'unknown';
  return classOfHttpStatus(Number(match[1] ?? match[2]));
}
