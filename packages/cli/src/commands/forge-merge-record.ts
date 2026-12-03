/**
 * What a run's forge call records on the run's item. A `pr.merge` records itself when the
 * forge applied it, or refused it because the pull request was already merged; the facts
 * come from the forge's answer, never from the request: the merge result, or the refusal's
 * evidence of the earlier merge. `recordForgeMerge` owns the rule for what is written. An
 * applied `pr.create` records the pull request as the item's change, which a run's end then
 * reads the forge through for a merge made any other way.
 */
import { closeDatabase } from '@archon/core/db/connection';
import { recordForgeMerge, type ForgeMergeRecord } from '@archon/workflows/item-merge-record';
import { readCallingNode } from '../utils/calling-node';
import { createCliWorkflowHost } from '../utils/workflow-host';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { NoRunItemError, resolveRunItem } from './item-target';

export interface RunMergeFacts {
  /** The merged pull request's URL. */
  change: string;
  commit: string | null;
  /** When the forge says the change merged; absent from a plugin released before it. */
  at: string | undefined;
  /** The base branch the change landed on. */
  branch: string;
}

/** The run's item, or undefined for a run on none. A file-store run is never on an item. */
async function runItem(
  runId: string
): Promise<{ host: WorkflowHost; item: WorkflowItem } | undefined> {
  const host = await createCliWorkflowHost();
  try {
    return { host, item: await resolveRunItem(host, runId) };
  } catch (error) {
    if (error instanceof NoRunItemError) return undefined;
    throw error;
  }
}

/**
 * `no_merge_time`: the run is on an item, but the plugin reported no merge time, so
 * nothing is recorded rather than a time the forge did not give.
 */
export async function recordRunMerge(
  runId: string,
  facts: RunMergeFacts,
  env: NodeJS.ProcessEnv
): Promise<ForgeMergeRecord | 'no_item' | 'no_merge_time'> {
  try {
    const found = await runItem(runId);
    if (found === undefined) return 'no_item';
    const { at } = facts;
    if (at === undefined) return 'no_merge_time';
    return await recordForgeMerge(
      found.host.deps.store,
      found.item,
      { ...facts, at },
      { via: 'forge', fromRun: readCallingNode(runId, env) }
    );
  } finally {
    await closeDatabase();
  }
}

/** Record the pull request a run's `pr.create` opened as its item's change. */
export async function recordRunChange(
  runId: string,
  change: string,
  env: NodeJS.ProcessEnv
): Promise<'recorded' | 'no_item'> {
  try {
    const found = await runItem(runId);
    if (found === undefined) return 'no_item';
    const { projectKey, key } = found.item;
    await found.host.deps.store.recordItemChange({
      projectKey,
      key,
      change,
      fromRun: readCallingNode(runId, env),
    });
    return 'recorded';
  } finally {
    await closeDatabase();
  }
}
