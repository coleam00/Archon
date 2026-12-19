import type { OperatorRoutes } from './operator-routes';
import type { RouteStores } from './route-stores';

// A route holds the store and host records as readers: each write below fails type-check, so
// type-check fails here if a reader ever exposes one. Never called; it is only type-checked.
export function routeStoresRefuseWrites({ store, records }: RouteStores): void {
  // @ts-expect-error a reader cannot set a hold
  void store.setHold;
  // @ts-expect-error a reader cannot create a run
  void store.createWorkflowRun;
  // @ts-expect-error a reader cannot record an item's change
  void store.recordItemChange;
  // @ts-expect-error a reader cannot delete runs
  void store.deleteOldWorkflowRuns;
  // @ts-expect-error a reader cannot bind a conversation checkout
  void records.conversations.bindConversationCheckout;
  // @ts-expect-error a reader cannot create a user
  void records.users.findOrCreateUserByPlatformIdentity;
}

// The operator table as routes hold it: its routes, the chat dispatch and the attention reads,
// with no store to write through. Type-check fails here if one becomes reachable.
export function operatorRoutesRefuseWrites(operator: OperatorRoutes): void {
  // @ts-expect-error routes hold no operator deps, so no hold store
  void operator.holds;
  // @ts-expect-error routes hold no operator deps, so no item record store
  void operator.itemRecords;
  // @ts-expect-error the attention queue's store only reads
  void operator.attention.queue.store.setHold;
  // @ts-expect-error the attention queue's store only reads
  void operator.attention.queue.store.answerItemAsk;
  // @ts-expect-error the attention reads hold no run writes
  void operator.attention.operations.cancelWorkflow;
}
