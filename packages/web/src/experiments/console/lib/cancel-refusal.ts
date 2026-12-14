import type { components } from '@/lib/api.generated';
import { HttpError } from './http';

type CancelRefusal = components['schemas']['RunCancelRefusal'];

/**
 * Why the server refused a cancel, read from the error the cancel request threw; undefined for
 * any other failure. The body is the operation's own refusal shape, so it is read as typed.
 */
export function cancelRefusalOf(error: unknown): CancelRefusal | undefined {
  if (!(error instanceof HttpError)) return undefined;
  const body = error.serverBody as components['schemas']['RunCancelRefusalError'] | undefined;
  return typeof body?.refusal?.code === 'string' ? body.refusal : undefined;
}

/**
 * Whether a refused cancel leaves abandon as the operator's next step: no owner answered, or
 * the owner could not be stopped, so the run is unchanged and its process may be gone. Any
 * other refusal (it already finished, it is starting, the caller may not) is not one abandon
 * answers.
 */
export function cancelRefusalOffersAbandon(refusal: CancelRefusal): boolean {
  return refusal.code === 'no_owner_answered' || refusal.code === 'not_stopped';
}
