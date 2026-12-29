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
 * A fault of a start's preparation whose outcome could not be written on the start either, so
 * the start does not say why it did not begin: `writeError` is why not.
 */
export class UnrecordedFaultError extends AggregateError {
  constructor(
    message: string,
    fault: unknown,
    readonly writeError: unknown
  ) {
    super([fault, writeError], message);
    this.name = 'UnrecordedFaultError';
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

/**
 * Of what preparing starts failed with, the errors no start tells of: why the store did not take
 * a fault, and any error that ended the pass outside a start, such as a listing that failed.
 */
export function unrecordedFaults(errors: readonly unknown[]): unknown[] {
  return errors.flatMap(error =>
    error instanceof ResourceStartDrainError
      ? error.failures.flatMap(failure =>
          failure.error instanceof UnrecordedFaultError ? [failure.error.writeError] : []
        )
      : [error]
  );
}
