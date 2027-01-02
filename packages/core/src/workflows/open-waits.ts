/** The open waits an observation pass reads for, as a source is handed them. */
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { ObservedItemWait } from '@archon/workflows/webhook-source-plugin';
import { InvalidCodebaseDefaultCwdError } from '../utils/codebase-path';
import { observedRepos, type ObservedRepos } from './observed-repos';

const log = createLogger('webhook-sources');

/** What an observation pass reads in the store, and the one thing it writes on a wait. */
export type ItemWaitObserverStore = Pick<
  IWorkflowStore,
  'listOpenItemWaits' | 'recordItemWaitReason' | 'getItem' | 'getWorkflowRun' | 'getCodebase'
> &
  Partial<Pick<IWorkflowStore, 'closeWaitCannotMeet' | 'getStartReceipt'>>;

/** An open wait with the store's id of it, which the plugin contract does not carry. */
export interface OpenWait {
  id: string;
  wait: ObservedItemWait;
  deadlineAt: string;
  /** The reason stored when the pass began. */
  cannotEndReason: string | null;
  /** The project codebase id of the run that left the wait, when known. */
  codebaseId?: string | null;
}

/**
 * Every open wait, and which repositories the project of each owns. That is read in the
 * project's checkout, so a wait of a project whose stored path cannot be used is left out, and
 * logged with its repair, and never stops the other projects' waits.
 */
export async function readOpenWaits(
  store: ItemWaitObserverStore
): Promise<{ open: OpenWait[]; repos: ObservedRepos }> {
  const codebases = new Map<
    string,
    Promise<{ id: string; remote: string | null; cwd: string } | null>
  >();
  const codebaseOf = async (
    runId: string
  ): Promise<{ id: string; remote: string | null; cwd: string } | null> => {
    const run = await store.getWorkflowRun(runId);
    if (run?.codebase_id == null) return null;
    const { codebase_id: codebaseId } = run;
    const codebase =
      codebases.get(codebaseId) ??
      store.getCodebase(codebaseId).then(found =>
        found === null
          ? null
          : {
              id: codebaseId,
              remote: found.repository_url ?? null,
              cwd: found.default_cwd,
            }
      );
    codebases.set(codebaseId, codebase);
    return codebase;
  };
  const open: OpenWait[] = [];
  const checkouts = new Map<string, string>();
  for (const wait of await store.listOpenItemWaits()) {
    const item = await store.getItem(wait.itemId);
    if (item === null) continue;
    let codebase: Awaited<ReturnType<typeof codebaseOf>>;
    try {
      codebase = await codebaseOf(wait.runId);
    } catch (error) {
      if (!(error instanceof InvalidCodebaseDefaultCwdError)) throw error;
      log.warn({ err: error, runId: wait.runId }, 'source_observe_wait_checkout_unusable');
      tellOperator(`Run ${wait.runId} waits for an event that is not looked for: ${error.message}`);
      continue;
    }
    if (codebase !== null) checkouts.set(wait.runId, codebase.cwd);
    const observed = {
      workflowName: wait.workflowName,
      event: wait.event,
      about: wait.about,
      subject: wait.subject,
      sinceCommit: wait.sinceCommit,
      itemKey: item.key,
      runId: wait.runId,
      remote: codebase?.remote ?? null,
    };
    const { id, deadlineAt, cannotEndReason } = wait;
    open.push({
      id,
      wait: observed,
      deadlineAt,
      cannotEndReason,
      codebaseId: codebase?.id ?? null,
    });
  }
  return { open, repos: observedRepos(checkouts) };
}

/** Two waits of a run can read the same; a source is handed one of them. */
export function distinctWaits(open: readonly OpenWait[]): ObservedItemWait[] {
  return [...new Map(open.map(({ wait }) => [JSON.stringify(wait), wait])).values()];
}
