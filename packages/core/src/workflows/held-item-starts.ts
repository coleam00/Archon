/**
 * Which item each held binding start names, for the store adapter's held-start reads. Its own
 * module so a test reaches it without the adapter's database and provider imports.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import type { ItemNamingHeldStart } from '@archon/workflows/schemas/item-held-start';
import { CheckoutCodebaseAmbiguousError } from '../services/codebase-checkout-resolver';
import type { WaitingBinding } from '../db/install-hold';
import type { StartPlace } from './start-project';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.held-item-starts');
  return cachedLog;
}

type ProjectKeyOf = (place: StartPlace) => Promise<string | null>;

/**
 * The project a waiting or withdrawn binding is read in, resolved through `projectKeyOf`. A
 * checkout that matches more than one is logged and read in none, so it cannot fail every
 * read; its preparation refuses such a start.
 */
export function heldStartProjectKey(projectKeyOf: ProjectKeyOf): ProjectKeyOf {
  return async place => {
    try {
      return await projectKeyOf(place);
    } catch (error) {
      if (!(error instanceof CheckoutCodebaseAmbiguousError)) throw error;
      getLog().warn({ err: error, cwd: place.cwd }, 'held_start.project_ambiguous');
      tellOperator(
        `A waiting start belongs to no single project, so it is left out: ${error.message}`
      );
      return null;
    }
  };
}

/** Where the held-start reads get the waiting bindings and the project a start is in. */
export interface HeldStartSources {
  /** The bindings waiting to be prepared; with `itemKey`, those naming it. */
  listWaiting: (itemKey?: string) => Promise<readonly WaitingBinding[]>;
  /** Makes the resolver one read uses for all its starts (`startProject`). */
  projectKeys: () => ProjectKeyOf;
}

type PlacedHeldStart = Extract<ItemNamingHeldStart, { projectKey: string }>;

/**
 * The held binding starts that name an item, each with the item it names, in the project
 * recorded with it, or its checkout's (`startProject`).
 *
 * `all` is the read that shows them, every item's or with `itemKey` those naming it: a start
 * whose checkout matches more than one registered codebase is logged and listed unplaced, with
 * the reason, so one such checkout cannot fail a read of every item (#286) and the start still
 * shows on the item reads its key names. `naming` is the read of one item's starts a decision
 * depends on, so it still fails on that ambiguity. Any other failure throws from both.
 */
export function heldStartReads(sources: HeldStartSources): {
  all: (itemKey?: string) => Promise<ItemNamingHeldStart[]>;
  naming: (itemKey: string) => Promise<PlacedHeldStart[]>;
} {
  const read = async (
    naming: string | undefined,
    listAmbiguous: boolean
  ): Promise<ItemNamingHeldStart[]> => {
    const held: ItemNamingHeldStart[] = [];
    const projectKeyOf = sources.projectKeys();
    for (const start of await sources.listWaiting(naming)) {
      const { startId, receiptId, bindingId, hostId, workflow, receivedAt, itemKey, cwd } = start;
      if (itemKey === null) continue;
      const { problem, retry } = start;
      const listed = {
        startId,
        receiptId,
        bindingId,
        hostId,
        workflow,
        receivedAt,
        problem,
        retry,
      };
      const fields = { ...listed, itemKey };
      let projectKey: string | null;
      try {
        projectKey = await projectKeyOf(start);
      } catch (error) {
        if (!listAmbiguous || !(error instanceof CheckoutCodebaseAmbiguousError)) throw error;
        getLog().warn({ err: error, receiptId, cwd }, 'held_start_project_ambiguous');
        held.push({ ...fields, projectKey: null, unplaced: error.message });
        continue;
      }
      if (projectKey !== null) held.push({ ...fields, projectKey });
    }
    return held;
  };
  return {
    all: itemKey => read(itemKey, true),
    naming: async itemKey =>
      (await read(itemKey, false)).filter(
        (start): start is PlacedHeldStart => start.projectKey !== null
      ),
  };
}
