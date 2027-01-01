/**
 * The chat text for a failure: the error's own words with every credential Archon knows masked.
 * No word in an error decides whether it is shown. A key only a provider's own login knows
 * appears as the vendor wrote it: the vendors we checked leave it out or mask it themselves. An
 * adapter whose threads anyone may read masks such a key by its format (`redactPublicText`).
 */
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';
import { spellWorkflowCommand, type WorkflowCommandSurface } from '@archon/workflows/deps';
import type { ProviderFailure } from '@archon/provider-contract';
import { redactCredentialText } from '@archon/paths/credential-redaction';

const SHOWN_EVIDENCE_MAX_CHARS = 600;

/** The vendor's words, masked before they are cut, so no part of a key across the cut shows. */
function shownEvidence(evidence: string, credentialValues: readonly string[]): string {
  const text = redactCredentialText(evidence, { values: credentialValues }).trim();
  return text.length > SHOWN_EVIDENCE_MAX_CHARS
    ? `${text.slice(0, SHOWN_EVIDENCE_MAX_CHARS)}…`
    : text;
}

/**
 * The chat message for a turn whose provider reported a typed failure. The advice follows the
 * class the provider chose from its SDK's structured signals; the evidence is shown, never read
 * to pick the advice. `credentialValues` are the secrets only the turn knows.
 */
export function formatProviderFailure(
  failure: ProviderFailure,
  credentialValues: readonly string[]
): string {
  const shown = shownEvidence(failure.evidence, credentialValues);
  return `⚠️ ${providerAdvice(failure, shown !== '' ? `: ${shown}` : '')}`;
}

function providerAdvice(failure: ProviderFailure, detail: string): string {
  switch (failure.class) {
    case 'auth':
      return `The AI provider rejected its credentials${detail}. Reconnect it in Settings → Agents, or log in again with the provider's own CLI.`;
    case 'quota_exhausted':
      return `AI usage limit reached${failure.resetAt !== undefined ? ` (resets ${failure.resetAt})` : ''}. Please wait and try again.`;
    case 'budget_exceeded':
      return 'The turn stopped at its spend limit.';
    case 'misconfigured':
      return `The AI provider is not set up correctly${detail}. Fix its configuration, then try again; retrying unchanged will fail the same way.`;
    case 'rate_limited':
      return 'The AI provider is rate limiting requests. Wait a moment and try again.';
    case 'overloaded':
      return `The AI provider is at capacity${detail}. Wait and try again.`;
    case 'transient':
      return `The AI provider failed temporarily${detail}. Try again.`;
    case 'schema_unmet':
      return `The AI could not produce output matching the required format${detail}. Try again.`;
    case 'unknown':
      return `AI error${detail}. Archon cannot tell whether trying again will help. /reset helps only if the agent session itself is the problem, such as a full context window. It ends this conversation's paused and failed runs and removes their worktrees, with uncommitted files.`;
    default: {
      const exhaustive: never = failure.class;
      return exhaustive;
    }
  }
}

/**
 * The chat message for a thrown error.
 *
 * @param error - The error to show
 * @param surface - The surface the message is shown on; spells any command it suggests
 * @param credentialValues - Secrets only the caller knows, such as a chat turn's env values
 * @returns The error's message, masked
 */
export function classifyAndFormatError(
  error: Error,
  surface: WorkflowCommandSurface = {},
  credentialValues: readonly string[] = []
): string {
  // A failed terminal write leaves a non-terminal run holding its working path.
  // Resetting the conversation cannot recover it.
  if (error instanceof TerminalStatusWriteError) {
    return (
      '⚠️ The workflow ran, but its final status could not be saved, so it may still show ' +
      `as running. Check \`${spellWorkflowCommand(surface, 'status')}\` before starting another run on this project.`
    );
  }

  const masked = redactCredentialText(error.message, { values: credentialValues });
  return `⚠️ ${masked.trim() === '' ? 'An unexpected error occurred.' : masked}`;
}
