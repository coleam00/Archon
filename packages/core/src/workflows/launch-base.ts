/**
 * The base a fresh start on an item is cut from and proposes against: the item's landing
 * branch. Every entry point (the CLI, a chat or API dispatch, a binding) resolves it here,
 * before admission and outside any lock, because it reads the remote.
 */
import { landingSourceText } from '@archon/workflows/item-landing';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { Codebase } from '../schemas/codebase';
import { projectKeyForCodebase } from '@archon/paths';
import {
  resolveWorkflowGithubEnvironment,
  type WorkflowGithubDeps,
} from '@archon/workflows/run-credential-env';
import { refuseInPlaceLanding, resolveRunLanding } from './item-landing';

/** The branch a launch is cut from, and where it came from for a reader. */
export interface LaunchBase {
  branch: string;
  /** For a reader: `--base`, or which item's landing branch. */
  source: string;
}

export interface LaunchBaseRequest {
  /**
   * The item the start is on: its key in the codebase's project, or the item already read.
   * Absent, the item is that of `continuedRunId`.
   */
  item?: string | WorkflowItem;
  /** The run an adopt or supersede continues. */
  continuedRunId?: string;
  /**
   * The run works in the project checkout, which is cut from nothing, so an item with a
   * landing branch refuses it. An adopted lane keeps the adopted run's checkout and its
   * cut-from, so it is not in place here.
   */
  inPlace: boolean;
  /**
   * What the remote read authenticates with: the launching user's GitHub credential, or
   * its scrub (`remoteReadEnv`). Called only when the item records a branch, so a start
   * on no item resolves no credential. This process's env when unset.
   */
  remoteEnv?: () => Promise<NodeJS.ProcessEnv>;
}

type LaunchBaseStore = Pick<
  IWorkflowStore,
  'getItemRuns' | 'getWorkflowRun' | 'getItem' | 'getItemLanding' | 'listItemLinks'
>;

/**
 * The landing branch of the item a fresh start is on, or undefined when the start is on no
 * item, on no registered project, or on an item that records no branch: the base is then
 * left to repo config, the codebase default and detection, as for any start.
 *
 * Throws `LandingBranchRefusedError` when the branch is missing on the remote or cannot be
 * read, or when an in-place run would claim a branch it was not cut from.
 */
export async function prepareLaunchBase(
  store: LaunchBaseStore,
  codebase: Codebase | null,
  request: LaunchBaseRequest
): Promise<LaunchBase | undefined> {
  if (codebase === null) return undefined;
  const item = await launchItem(store, codebase, request);
  if (!item) return undefined;
  const landing = await resolveRunLanding(store, codebase, item, request.remoteEnv);
  if (!landing) return undefined;
  if (request.inPlace) refuseInPlaceLanding(item, landing);
  return {
    branch: landing.branch,
    source: `landing branch of item ${item.key}, ${landingSourceText(landing)}`,
  };
}

async function launchItem(
  store: LaunchBaseStore,
  codebase: Codebase,
  { item, continuedRunId }: LaunchBaseRequest
): Promise<WorkflowItem | null> {
  if (typeof item === 'object') return item;
  if (item !== undefined)
    return (
      (await store.getItemRuns(projectKeyForCodebase(codebase, codebase.default_cwd), item))
        ?.item ?? null
    );
  if (continuedRunId === undefined) return null;
  const continued = await store.getWorkflowRun(continuedRunId);
  return continued?.item_id ? store.getItem(continued.item_id) : null;
}

/**
 * This process's env with `userId`'s GitHub credential, or its scrub, for reading the
 * remote as the user the run works for rather than as the process that starts it.
 */
export async function remoteReadEnv(
  deps: WorkflowGithubDeps,
  codebase: Pick<Codebase, 'repository_url'>,
  userId: string | undefined
): Promise<NodeJS.ProcessEnv> {
  const { envVars } = await resolveWorkflowGithubEnvironment(deps, codebase, userId, {
    envVars: {},
  });
  return { ...process.env, ...envVars };
}
