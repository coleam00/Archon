import type { CliCommandHost } from './command-host';

// A CLI command holds the store and host records as readers: each write below fails
// type-check, so type-check fails here if the command host ever exposes one. Never called; it
// is only type-checked.
export function commandHostRefusesWrites({ deps, records, operations }: CliCommandHost): void {
  // @ts-expect-error a command cannot create a run
  void deps.store.createWorkflowRun;
  // @ts-expect-error a command cannot fail a run
  void deps.store.failWorkflowRun;
  // @ts-expect-error a command cannot set a hold
  void deps.store.setHold;
  // @ts-expect-error a command cannot put a state document but through its writer
  void deps.store.putStateDocument;
  // @ts-expect-error a command cannot record an item's change but through its writer
  void deps.store.recordItemChange;
  // @ts-expect-error a command cannot persist a run event but through its writer
  void deps.store.persistWorkflowEvent;
  // @ts-expect-error a command cannot add a message
  void records.messages;
  // @ts-expect-error a command cannot bind a conversation checkout
  void records.conversations.bindConversationCheckout;
  // @ts-expect-error a command cannot create a user but through its writer
  void records.users.findOrCreateUserByPlatformIdentity;
  // @ts-expect-error a command cannot cancel a run but through the operator table
  void operations.cancelWorkflow;
  // @ts-expect-error a command reaches no engine callback that writes
  void deps.runEndedStarts;
}
