/**
 * The run store a dry run's executed code acts on in place of the install's: a real file store
 * in the simulation's scratch, holding the simulated run. A command the code calls opens it by
 * its root (`simulation.storeRoot` in `ARCHON_NODE_EXECUTION`) and then runs what it runs for a
 * run, so revisions, leases and notice bounds hold by the same code.
 */
import {
  getProjectStoragePaths,
  projectKeyForStorageRoot,
  resolveProjectStorageKey,
} from '@archon/paths';
import { z } from 'zod';
import { createFileWorkflowStore } from '../file-store';
import {
  StateDocumentTooLargeError,
  stateDocumentNameSchema,
  statePutSchema,
  validateStateValue,
} from '../state-document-store';
import type { IWorkflowStore } from '../store';
import { readWorkflowNotices, type RecordedWorkflowNotice } from '../workflow-notice';
import { DRY_RUN_ID } from './context';
import { readDryRunFires, type DryRunFire } from './fires';

/**
 * The project's state documents a dry run starts with, by name, held to what a put accepts. An
 * author's file is checked against it before the walk: refused later, a document would fail the
 * first executed node, and an `expect: failed` fixture could take that for its own failure.
 */
export const dryRunStateSchema = z
  .record(stateDocumentNameSchema, statePutSchema.shape.value)
  .superRefine((documents, ctx) => {
    for (const [name, value] of Object.entries(documents)) {
      try {
        validateStateValue(value, name);
      } catch (error) {
        if (!(error instanceof StateDocumentTooLargeError)) throw error;
        ctx.addIssue({ code: 'custom', path: [name], message: error.message });
      }
    }
  });
export type DryRunState = Readonly<z.infer<typeof dryRunStateSchema>>;

export interface DryRunStoreStart {
  workflowName: string;
  cwd: string;
  /** The project's state documents the run finds, by name, each at revision 1. */
  state?: DryRunState | undefined;
}

export interface DryRunStore {
  readonly root: string;
  /** Creates the store at the first call; a simulation that executes nothing creates none. */
  open(): Promise<IWorkflowStore>;
  /** The notices executed code emitted, in order. Throws when the store could not be created. */
  notices(): Promise<RecordedWorkflowNotice[]>;
  /** The trigger fires executed code asked for, in order. */
  fires(): Promise<DryRunFire[]>;
}

export function dryRunStore(root: string, start: DryRunStoreStart): DryRunStore {
  let opened: Promise<IWorkflowStore> | undefined;
  return {
    root,
    open: () => (opened ??= createDryRunStore(root, start)),
    notices: async () => {
      if (opened === undefined) return [];
      const events = await (await opened).listEventsForRuns([DRY_RUN_ID], ['workflow_notice']);
      return readWorkflowNotices(events.get(DRY_RUN_ID) ?? []);
    },
    fires: async () => (opened === undefined ? [] : await readDryRunFires(root)),
  };
}

async function createDryRunStore(
  root: string,
  { workflowName, cwd, state = {} }: DryRunStoreStart
): Promise<IWorkflowStore> {
  const store = await createFileWorkflowStore({ root });
  await store.createWorkflowRun({ id: DRY_RUN_ID, workflow_name: workflowName, user_message: '' });
  // A simulation belongs to no registered project, so its documents are filed under its directory.
  const projectRoot = getProjectStoragePaths(resolveProjectStorageKey(null, cwd)).root;
  // A run's output root names its project to `archon state`; nothing is written there.
  await store.updateWorkflowRun(DRY_RUN_ID, { status: 'running', output_root: projectRoot });
  const scope = { kind: 'project', key: projectKeyForStorageRoot(projectRoot) } as const;
  for (const [name, value] of Object.entries(state))
    await store.putStateDocument({
      scope,
      name,
      value,
      ifRevision: 0,
      writer: { kind: 'surface', via: 'cli' },
    });
  return store;
}
