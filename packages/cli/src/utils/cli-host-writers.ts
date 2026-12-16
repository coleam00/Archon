/**
 * The writes a CLI command makes outside the operator table through the workflow host it was
 * given, one named function each. A command holds the host only as a reader
 * (`command-host.ts`), so a write it still makes is one of these, called by its name; the
 * writes it makes without a host are `cliWriters` (`cli-writers.ts`).
 *
 * `scripts/check-operator-surface.ts` reads this module with `cli-writers.ts`: each key needs
 * its entry, with its reason, on `scripts/operator-surface-paths.ts`, and a command that reaches
 * a function wrapped here other than through these writers fails `bun run lint`. So keep this
 * module to the writes alone: every value it imports becomes one a command may not reach
 * directly.
 */
import { registerRepository } from '@archon/core/handlers/clone';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { recordForgeMerge } from '@archon/workflows/item-merge-record';
import type { IWorkflowStore } from '@archon/workflows/store';
import { emitWorkflowNotice } from '@archon/workflows/workflow-notice';
import { cliRunAsUser } from './cli-run-as';

type Store = IWorkflowStore;

/**
 * The writes a command makes through the workflow host it was given, so through the store
 * the install selects and the run-end drain that wraps it. Built once per command host
 * (`createCliCommandHost`); never over a store of its own.
 */
export function cliHostWriters(host: Pick<WorkflowHost, 'deps' | 'records'>) {
  const { store } = host.deps;
  return {
    putStateDocument: (input: Parameters<Store['putStateDocument']>[0]) =>
      store.putStateDocument(input),
    patchStateDocument: (input: Parameters<Store['patchStateDocument']>[0]) =>
      store.patchStateDocument(input),
    deleteStateDocument: (input: Parameters<Store['deleteStateDocument']>[0]) =>
      store.deleteStateDocument(input),
    claimStateDocument: (input: Parameters<Store['claimStateDocument']>[0]) =>
      store.claimStateDocument(input),
    persistWorkflowEvent: (input: Parameters<Store['persistWorkflowEvent']>[0]) =>
      store.persistWorkflowEvent(input),
    createWorkflowEvent: (input: Parameters<Store['createWorkflowEvent']>[0]) =>
      store.createWorkflowEvent(input),
    /** A notice a run's node records on the run (`archon workflow notice`, a forge wait). */
    emitWorkflowNotice: (input: Parameters<typeof emitWorkflowNotice>[1]) =>
      emitWorkflowNotice(store, input),
    /** Register the repository at a path as a project, as a first use of it does. */
    registerRepository: (localPath: string) =>
      registerRepository(host.records.codebases, localPath),
    /** The user this CLI identity acts as, created on first sight. */
    cliRunAsUser: () => cliRunAsUser(host.records.users),
    recordItemChange: (input: Parameters<Store['recordItemChange']>[0]) =>
      store.recordItemChange(input),
    /** What a forge merge records on the item: its merge, and its landing when it has none. */
    recordForgeMerge: (
      item: Parameters<typeof recordForgeMerge>[1],
      facts: Parameters<typeof recordForgeMerge>[2],
      source: Parameters<typeof recordForgeMerge>[3]
    ) => recordForgeMerge(store, item, facts, source),
    /** `archon trigger withdraw`: an untouched queued start leaves the queue. */
    withdrawQueuedStart: (requestId: string) => store.withdrawQueuedResourceStart(requestId),
    /** `archon trigger recover-preparation`: a stopped owner's binding preparation is reset. */
    resetTriggerPreparation: (input: Parameters<Store['resetStartBindingPreparation']>[0]) =>
      store.resetStartBindingPreparation(input),
    /** `archon update` holds the install while it swaps the engine. */
    setInstallHold: (setBy: string, reason: string) =>
      store.setHold({ target: { scope: 'install' }, setBy, reason }),
    /** The hold `setInstallHold` set, withdrawn only while it is that set (`setId`). */
    withdrawInstallHold: (setId: string) => store.withdrawHold({ scope: 'install' }, { setId }),
  };
}

export type CliHostWriters = ReturnType<typeof cliHostWriters>;
