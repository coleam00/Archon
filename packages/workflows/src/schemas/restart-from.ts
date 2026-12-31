import { z } from 'zod';
import { OPERATOR_START_BINDING_ID, readResourceStartOrigin } from './resource-start';
import { PR_HEAD_METADATA_KEY } from './start-checkout';

/** Where a top-level run is started again; see `restartFrom`. */
export const restartFromSchema = z.enum(['record', 'binding', 'operator']);
export type RestartFrom = z.infer<typeof restartFromSchema>;

/**
 * Where a top-level run is started again: from its `record` (`workflow restart`), or, for a run
 * started on a pull request's head, by what started it, which reads the head again: a new event
 * for its `binding`, or a new request by an `operator` when no binding started it. A restart from
 * the record has no lane that fetches a head, so it would run on the base branch; the restart
 * route refuses it, an unreadable head record included.
 */
export function restartFrom(run: {
  metadata: Readonly<Record<string, unknown>> | null | undefined;
}): RestartFrom {
  if (run.metadata?.[PR_HEAD_METADATA_KEY] === undefined) return 'record';
  return readResourceStartOrigin(run.metadata)?.bindingId === OPERATOR_START_BINDING_ID
    ? 'operator'
    : 'binding';
}
