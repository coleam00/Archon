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
  // @ts-expect-error a reader cannot update a conversation
  void records.conversations.updateConversation;
  // @ts-expect-error a reader cannot create a user
  void records.users.findOrCreateUserByPlatformIdentity;
}
