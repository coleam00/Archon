import type { components } from '@/lib/api.generated';
import { HttpError } from './http';

type ResumeRefusal = components['schemas']['ResumeRefusal'];

/**
 * Why the server refused a resume, read from the error the resume request threw; undefined for
 * any other failure. The body is the route's own error shape, so it is read as typed.
 */
export function resumeRefusalOf(error: unknown): ResumeRefusal | undefined {
  if (!(error instanceof HttpError)) return undefined;
  const body = error.serverBody as components['schemas']['ResumeWorkflowRunError'] | undefined;
  return typeof body?.refusal?.kind === 'string' ? body.refusal : undefined;
}

/** What the console does with a refused resume, beyond showing the server's message. */
export interface RefusedResume {
  /** The run that holds what the refused run needs, to link; null when no run does. */
  holderRunId: string | null;
  /** Resuming again cannot work until something else changes the run, so Resume is not offered. */
  closed: boolean;
}

/** One answer per refusal kind; a kind the server adds fails the type check here. */
export function refusedResume(refusal: ResumeRefusal): RefusedResume {
  switch (refusal.kind) {
    case 'item_held':
    case 'checkout_held':
    case 'resource_busy':
      return { holderRunId: refusal.holderRunId ?? null, closed: false };
    case 'run_limit_full':
    case 'install_held':
    case 'already_continuing':
    case 'live_owner':
    case 'owner_unreachable':
    // Only an automatic claim is refused for it; a resume by hand still claims the run.
    case 'outcome_unknown':
      return { holderRunId: null, closed: false };
    // The run must be answered, restarted from its record, or abandoned instead.
    case 'not_resumable':
    case 'awaiting_answer':
    case 'run_files_retired':
    case 'checkout_released':
    case 'checkout_missing':
      return { holderRunId: null, closed: true };
    default: {
      // A console older than its server still shows the server's message for a new kind.
      const unhandled: never = refusal.kind;
      void unhandled;
      return { holderRunId: null, closed: false };
    }
  }
}
