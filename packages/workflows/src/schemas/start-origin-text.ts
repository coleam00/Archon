import { z } from 'zod';
import { runStartOriginSchema, type RunStartOrigin, type StartCause } from './resource-start';

/**
 * What caused a start, in words. It mentions another run in passing, so it gives only the
 * first 8 characters of that run's id. Every kind has its own arm and there is no
 * default, so a new kind fails the type-check here until it is worded.
 */
export function startCauseText(cause: StartCause): string {
  switch (cause.kind) {
    case 'run_ended':
      return `after run ${cause.runId.slice(0, 8)} ended`;
    case 'run_failed':
      return `after run ${cause.runId.slice(0, 8)} failed`;
    case 'asks_settled':
      return `after the asks of run ${cause.runId.slice(0, 8)} settled`;
    case 'limit_used_up':
      return `when limit '${cause.limit}' was used up`;
    case 'run_fired':
      return `fired by run ${cause.runId.slice(0, 8)}${cause.node === null ? '' : ` (${cause.node})`}`;
    case 'restart':
      return `restart of run ${cause.runId.slice(0, 8)}`;
    case 'operator_start':
      return 'started by an operator';
    case 'timer':
      return 'by its timer';
    case 'receipt':
      return `trigger ${cause.sourceInstanceId}`;
  }
}

/**
 * Why a binding started a run, for a runs-list row with no message: the binding, then its
 * cause. A trigger named like its binding (pack-generated files) is not repeated. The CLI
 * prints it and the server serves it as `start_origin.text`, so the console shows the same
 * words.
 */
export function startOriginText(origin: RunStartOrigin): string {
  const { bindingId, cause } = origin;
  // A restart's or an operator start's binding id is a fixed name, not a binding the operator wrote.
  if (cause?.kind === 'restart' || cause?.kind === 'operator_start') return startCauseText(cause);
  const named = cause?.kind === 'receipt' && cause.sourceInstanceId === bindingId;
  return cause === null || named
    ? `binding ${bindingId}`
    : `binding ${bindingId} · ${startCauseText(cause)}`;
}

/** Why a binding started a run, as a list carries it: the cause, and the same in words. */
export const startOriginWithTextSchema = runStartOriginSchema.extend({ text: z.string() });

export function startOriginWithText(
  origin: RunStartOrigin
): z.infer<typeof startOriginWithTextSchema> {
  return { ...origin, text: startOriginText(origin) };
}
