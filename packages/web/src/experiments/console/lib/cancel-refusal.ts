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
 * Whether the engine names abandon as the operator's next step after this refused cancel. The
 * engine decides it where it refuses; the console only reads it.
 */
export function cancelRefusalNextIsAbandon(refusal: CancelRefusal): boolean {
  return 'next' in refusal && refusal.next === 'abandon';
}
