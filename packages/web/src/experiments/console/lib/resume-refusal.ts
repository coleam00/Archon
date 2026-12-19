import type { components } from '@/lib/api.generated';
import { HttpError } from './http';

type ResumeRefusal = components['schemas']['RunResumeRefusal'];

/**
 * Why the server refused a resume, read from the error the resume request threw; undefined for
 * any other failure. The body is the operation's own refusal shape, so it is read as typed.
 */
export function resumeRefusalOf(error: unknown): ResumeRefusal | undefined {
  if (!(error instanceof HttpError)) return undefined;
  const body = error.serverBody as components['schemas']['RunResumeRefusalError'] | undefined;
  return typeof body?.refusal?.code === 'string' ? body.refusal : undefined;
}

/** What the console does with a refused resume, beyond showing the server's message. */
export interface RefusedResume {
  /** The run that holds what the refused run needs, to link; null when no run does. */
  holderRunId: string | null;
  /** The refusal is `final`: resuming again cannot work until something else changes the run. */
  closed: boolean;
}

/** The fields of a refusal the console acts on, as the server set them. */
export function refusedResume(refusal: ResumeRefusal): RefusedResume {
  return {
    holderRunId: 'holderRunId' in refusal ? (refusal.holderRunId ?? null) : null,
    closed: 'final' in refusal && refusal.final,
  };
}
