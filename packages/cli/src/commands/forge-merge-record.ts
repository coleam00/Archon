/**
 * What a run's forge call records on the run's item, through the item operations on the
 * operator table, as the operator acting from the calling node (`via: forge`). A `pr.merge`
 * records itself when the forge applied it, or refused it because the pull request was already
 * merged; the facts come from the forge's answer, never from the request: the merge result, or
 * the refusal's evidence of the earlier merge. `item merge-record` given the landing branch
 * applies the rule for what is written (`recordForgeMerge`). An applied `pr.create` records
 * the pull request, by URL and number, as the item's change (`item change-record`), which a
 * run's end then reads the forge through for a merge made any other way.
 */
import { closeDatabase } from '@archon/core/db/connection';
import type { ForgePrRecord } from '@archon/forge';
import type { ForgeMergeRecord } from '@archon/workflows/item-merge-record';
import { projectSelector } from '@archon/workflows/schemas/registered-project';
import { cliActor } from '../utils/calling-node';
import { OPERATOR_CALLER } from '../utils/cli-caller';
import { createCliCommandHost } from '../utils/command-host';
import { NoRunItemError, resolveRunItem } from './item-target';
import { invokeCliOperation } from './operator-operations';

export interface RunMergeFacts {
  /** The merged pull request's URL. */
  change: string;
  commit: string | null;
  /** When the forge says the change merged; absent from a plugin released before it. */
  at: string | undefined;
  /** The base branch the change landed on. */
  branch: string;
}

/**
 * The run's item, as an item operation's input names it (`projectSelector`), or undefined for a
 * run on none. A file-store run is never on an item.
 */
async function runItem(runId: string): Promise<{ project: string; item: string } | undefined> {
  try {
    const host = await createCliCommandHost();
    const { projectKey, key } = await resolveRunItem(host, runId);
    const project = await host.deps.store.getProjectByKey(projectKey);
    return { project: projectSelector(projectKey, project), item: key };
  } catch (error) {
    if (error instanceof NoRunItemError) return undefined;
    throw error;
  }
}

/**
 * `no_merge_time`: the run is on an item, but the plugin reported no merge time, so
 * nothing is recorded rather than a time the forge did not give. A refusal throws with its
 * message, for the forge call to report as a failed record.
 */
export async function recordRunMerge(
  runId: string,
  { change, commit, at, branch }: RunMergeFacts,
  env: NodeJS.ProcessEnv
): Promise<ForgeMergeRecord | 'no_item' | 'no_merge_time'> {
  try {
    const item = await runItem(runId);
    if (item === undefined) return 'no_item';
    if (at === undefined) return 'no_merge_time';
    const input = { ...item, change, at, branch };
    const recorded = await invokeCliOperation(
      'itemMergeRecord',
      commit === null ? input : { ...input, commit },
      cliActor(undefined, OPERATOR_CALLER, env),
      'forge',
      env
    );
    if (!recorded.ok) throw new Error(recorded.refusal.message);
    // Given a branch, the entry always says what it wrote.
    if (recorded.result.outcome === undefined)
      throw new Error('item merge-record answered a merge with a branch without its outcome');
    return recorded.result.outcome;
  } finally {
    await closeDatabase();
  }
}

/** Record the pull request a run's `pr.create` opened as its item's change. */
export async function recordRunChange(
  runId: string,
  { url, number }: Pick<ForgePrRecord, 'url' | 'number'>,
  env: NodeJS.ProcessEnv
): Promise<'recorded' | 'no_item'> {
  try {
    const item = await runItem(runId);
    if (item === undefined) return 'no_item';
    const recorded = await invokeCliOperation(
      'itemChangeRecord',
      { ...item, change: url, number },
      cliActor(undefined, OPERATOR_CALLER, env),
      'forge',
      env
    );
    if (!recorded.ok) throw new Error(recorded.refusal.message);
    return 'recorded';
  } finally {
    await closeDatabase();
  }
}
