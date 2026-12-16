/**
 * The tracker operation: let go of a tracked project's pass for a holder this host cannot
 * prove gone, such as a process on another host. It is the implementation of its declaration
 * in `./operator-declarations`; the operator table holds it.
 *
 * What a release frees and refuses is `releaseTrackerPass`'s. The engine's own release of a
 * holder it can prove gone stays inside the tracker and never comes through here.
 */
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { z } from 'zod';
import { loadConfig } from '../config/config-loader';
import { loadStoreSelection } from '../config/store-selection';
import { itemTrackerDestinationId, releaseTrackerPass } from '../db/item-tracker';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema } from './run-authorization';

export const trackerReleaseRefusalSchema = z.discriminatedUnion('code', [
  /** Only the operator or an admin may let go of a pass: another process then runs it. */
  notPermittedRefusalSchema,
  /**
   * The itemTracker config does not list the project. A tracked project is a config key,
   * not a registered codebase, so this is not `unknown_project`.
   */
  z.object({ code: z.literal('untracked_project'), message: z.string() }),
  /** The pass's holder is still running on this host. Nothing was released. */
  z.object({ code: z.literal('owner_running'), message: z.string() }),
  inputInvalidRefusalSchema,
]);
export type TrackerReleaseRefusal = z.infer<typeof trackerReleaseRefusalSchema>;

export const trackerReleaseRefusals = refusalSet({
  name: 'TrackerReleaseRefusal',
  schema: trackerReleaseRefusalSchema,
  kinds: {
    not_permitted: 'forbidden',
    untracked_project: 'unknown',
    owner_running: 'conflict',
    input_invalid: 'invalid',
  },
  described: {
    forbidden: 'Only the operator or an admin may release a tracker pass',
    unknown: 'The itemTracker config does not track that project',
    conflict: "The pass's holder is still running on this host; it was not released",
    invalid: 'The input does not fit: a tracked project key',
  },
});
const { refuse } = trackerReleaseRefusals;

const operation = operationOver<object>();

/**
 * Let go of `project`'s pass. A project no pass holds is a success (`not_held`): there is
 * nothing to free, and the operator's aim, a free pass, holds.
 */
const trackerRelease = operation(operatorDeclarations.trackerRelease, {
  input: z.strictObject({ project: z.string().min(1) }),
  result: z.object({ project: z.string(), outcome: z.enum(['released', 'not_held']) }),
  refusals: { set: trackerReleaseRefusals, codes: ['untracked_project', 'owner_running'] },
  run: async (_deps, { project }) => {
    // Tracker passes live only in the SQL store.
    if ((await loadStoreSelection()) === 'files')
      throw new FileStoreUnsupportedError('Tracker pass release');
    // Read only: a release on a fresh home must not create its config.
    const { itemTracker } = await loadConfig(undefined, { readOnly: true });
    if (!itemTracker?.projects.some(tracked => tracked.project === project))
      return refuse({
        code: 'untracked_project',
        message: `${project} is not a tracked project in the itemTracker config.`,
      });
    const outcome = await releaseTrackerPass(itemTrackerDestinationId(project));
    if (outcome === 'owner_running')
      return refuse({
        code: 'owner_running',
        message: `The process holding ${project}'s pass is running on this host; it was not released.`,
      });
    return { ok: true, result: { project, outcome } };
  },
});

/** The tracker operations; each is an entry on the operator table. */
export const trackerOperationEntries = { trackerRelease } as const;
