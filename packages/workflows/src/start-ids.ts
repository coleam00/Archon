import type { SourceReceiptAcceptance } from './schemas/resource-start';

/** The id of the start each binding of a receipt makes, the same at every call. */
export type StartIds = (bindingId: string) => string;

/**
 * An id for the start of each of a receipt's bindings, which it keeps until its run ends: the one
 * the acceptance gives, else a new one. Made before its wakes are resolved: a refused one is
 * recorded on the run that waits, by this id.
 */
export function newStartIds({
  bindings,
  evaluatedBindings = [],
  startIds = {},
}: SourceReceiptAcceptance): StartIds {
  const ids = new Map(
    [...bindings, ...evaluatedBindings].map(({ bindingId }) => [
      bindingId,
      startIds[bindingId] ?? crypto.randomUUID(),
    ])
  );
  return bindingId => {
    const id = ids.get(bindingId);
    if (id === undefined) throw new Error(`Binding '${bindingId}' is not one of this receipt's`);
    return id;
  };
}
