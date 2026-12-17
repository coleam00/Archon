/**
 * What a start carries past a start limit. A configured grant (`grants`) rides only on a start
 * an answered settlement of asks made (`answeredGrants`); an operator's grant (`grantedBy`) is
 * the granted retry itself, and its admission reads the item's other waiting starts first
 * (`waitingOnItem`).
 */
import {
  ASKS_SETTLED_SOURCE_ACTOR,
  type SourceReceiptInput,
} from '@archon/workflows/schemas/resource-start';
import type { IWorkflowStore } from '@archon/workflows/store';

/**
 * `binding` as a start caused by `sourceActor` carries it: the `grants` a trigger file declares
 * ride only on a start an answered settlement of asks made, since the answer is the operator's
 * decision. Every other start carries none: a settlement whose asks were all withdrawn, a
 * fire, or a retry of a start recorded without that answer. The one rule for which starts carry
 * a configured grant; admission counts what a start carries.
 */
export function answeredGrants<T extends { grants?: string }>(
  binding: T,
  sourceActor: SourceReceiptInput['sourceActor'] | undefined
): Omit<T, 'grants'> & { grants?: string } {
  if (sourceActor?.source === ASKS_SETTLED_SOURCE_ACTOR && sourceActor.display === 'answered')
    return binding;
  const { grants: _grants, ...rest } = binding;
  return rest;
}

/**
 * The other starts on item `itemId`, in its project, that wait for preparation, which a granted
 * start's admission reads again (`PreparedBindingInput.waitingOnItem`).
 */
export async function waitingOnItem(
  store: Pick<IWorkflowStore, 'listItemStarts'>,
  itemId: string,
  identity: { receiptId: string; bindingId: string }
): Promise<{ receiptId: string; bindingId: string }[]> {
  return (await store.listItemStarts(itemId)).flatMap(start =>
    start.phase === 'unprepared' &&
    (start.receiptId !== identity.receiptId || start.bindingId !== identity.bindingId)
      ? [{ receiptId: start.receiptId, bindingId: start.bindingId }]
      : []
  );
}
