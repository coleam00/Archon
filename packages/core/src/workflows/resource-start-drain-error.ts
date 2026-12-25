/**
 * What a drain of resource starts throws, and what of it another drain can still clear
 * (`drainFault`). A leaf module, so the drain and whoever reports one both read it.
 */

/**
 * A preparation, dispatch, resource drain, or damaged receipt failure. Unknown or untrusted
 * receipt origins omit `receiptId`. `refused` marks a start whose refusal its binding records:
 * no later drain prepares it, so only starting it again answers it.
 */
export interface ResourceStartDrainFailure {
  receiptId?: string;
  error: unknown;
  refused?: true;
}

/**
 * A drain's failures, each tagged with the receipt it belongs to, so a caller that fired
 * one receipt reports its own failures apart from other pending work on the host.
 */
export class ResourceStartDrainError extends AggregateError {
  constructor(readonly failures: readonly ResourceStartDrainFailure[]) {
    super(
      failures.map(failure => failure.error),
      `${String(failures.length)} resource start operation(s) failed; inspect their receipts or resources.`
    );
    this.name = 'ResourceStartDrainError';
  }
}

/**
 * What a later drain can still clear of the error a drain threw: the error without its refused
 * starts, or undefined when it held nothing else.
 */
export function drainFault(error: unknown): unknown {
  if (!(error instanceof ResourceStartDrainError)) return error;
  const rest = error.failures.filter(failure => failure.refused !== true);
  if (rest.length === error.failures.length) return error;
  return rest.length === 0 ? undefined : new ResourceStartDrainError(rest);
}
