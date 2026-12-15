/**
 * The one place Pi's backend error text is made safe. A backend's error can echo the
 * credential it was sent, and Pi carries that text everywhere from here: into the session
 * transcript, the retry warning, the turn's failure and its logs. So the error leaves the
 * runtime's single call to a backend (`streamSimple`) already masked, before Pi's agent
 * sees it. Status codes and the rest of the text stay, so Pi's retry classification and
 * Archon's failure classes still read them.
 *
 * Loaded with the turn (./turn.ts), never at import time: it value-imports pi-ai.
 */
import { redactCredentialValues } from '@archon/paths/credential-redaction';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';

/**
 * Mask `secretValues()` in every error the runtime's backend calls return. The values are
 * read when an error arrives, so a token rotated into the credential store mid-turn is
 * masked too. Pi's agent, its compaction and its summaries all stream through this one
 * method of the runtime the turn hands its session.
 */
export function redactBackendErrors(
  runtime: Pick<ModelRuntime, 'streamSimple'>,
  secretValues: () => readonly string[]
): void {
  const streamSimple = runtime.streamSimple.bind(runtime);
  const redact = (message: AssistantMessage): AssistantMessage =>
    message.errorMessage === undefined
      ? message
      : { ...message, errorMessage: redactCredentialValues(message.errorMessage, secretValues()) };
  runtime.streamSimple = (model, context, options) => {
    const source = streamSimple(model, context, options);
    const masked = createAssistantMessageEventStream();
    void (async () => {
      for await (const event of source) {
        masked.push(event.type === 'error' ? { ...event, error: redact(event.error) } : event);
      }
      // End iteration now, as the source's did; then hand on the result of a source
      // ended by `end(result)` rather than a final event (a resolved result stays put).
      masked.end();
      masked.end(redact(await source.result()));
    })();
    return masked;
  };
}
