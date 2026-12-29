/**
 * The chat text for a failure: the error's own words with every credential Archon knows masked.
 * No word in an error decides whether it is shown. A key only a provider's own login knows
 * appears as the vendor wrote it: the vendors we checked leave it out or mask it themselves.
 */
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';
import { spellWorkflowCommand, type WorkflowCommandSurface } from '@archon/workflows/deps';
import { TierResolutionError } from '@archon/workflows/model-validation';
import { UserAiPrefsError } from '@archon/workflows/base-ai-profile';
import type { ProviderFailure } from '@archon/provider-contract';
import { redactCredentialText } from '@archon/paths/credential-redaction';
import { formatPublicFailure, publicFailureLine, type PublicSurface } from './public-message';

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
 * to pick the advice. It is the vendor's own words, which nobody marked public, so public
 * threads get the advice alone. `credentialValues` are the secrets only the turn knows.
 */
export function formatProviderFailure(
  failure: ProviderFailure,
  surface: PublicSurface,
  credentialValues: readonly string[]
): string {
  if (surface.capabilities?.publicThreads) return publicFailureLine(providerAdvice(failure, ''));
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
      return `AI error${detail}. Try /reset if issue persists.`;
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
 * @param surface - The surface the message is shown on: spells any command it suggests, and
 *   says whether its threads are public
 * @param credentialValues - Secrets only the caller knows, such as a chat turn's env values
 * @returns The error's message, masked. On public threads, only what the error's raiser marked
 *   public
 */
export function classifyAndFormatError(
  error: Error,
  surface: WorkflowCommandSurface & PublicSurface = {},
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

  // An error's message may name a server path, so a public thread gets only what the raiser
  // marked public. Two classes in `@archon/workflows`, which cannot extend core's
  // `PublicMessageError`, say in their class doc that their message is: `TierResolutionError`,
  // shown in full below, and `UserAiPrefsError`.
  if (surface.capabilities?.publicThreads && !(error instanceof TierResolutionError)) {
    return formatPublicFailure(
      error,
      error instanceof UserAiPrefsError ? error.message : 'Archon could not handle this message.'
    );
  }

  const masked = redactCredentialText(error.message, { values: credentialValues });
  return `⚠️ ${masked.trim() === '' ? 'An unexpected error occurred.' : masked}`;
}
