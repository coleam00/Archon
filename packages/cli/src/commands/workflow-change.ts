/**
 * `archon workflow change`: record the change proposed for an item, such as its pull
 * request URL. A run's end on the item then reads the forge through it and records a merge
 * the forge reports, however the change was merged. An applied `archon forge pr.create` on
 * a run with an item records it by itself; this command is how `recordChange` in
 * `archon:script` reaches the engine. Recording again replaces it.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { ItemChange } from '@archon/workflows/schemas/item-change';
import { itemMergeChangeSchema } from '@archon/workflows/schemas/item-merge';
import { assertItemKey } from '@archon/workflows/schemas/workflow-run';
import { readCallingNode } from '../utils/calling-node';
import { writeJsonLine } from '../utils/stdout';
import { type ItemTarget, NoRunItemError, resolveItemTarget } from './item-target';

export type WorkflowChangeRequest = ItemTarget & { change: string };

export async function workflowChangeCommand(
  host: WorkflowHost,
  cwd: string,
  request: WorkflowChangeRequest,
  json: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  try {
    if (!itemMergeChangeSchema.safeParse(request.change).success)
      throw new Error('--change must be 1 to 2048 characters.');
    const { projectKey, key } = await resolveItemTarget(host, cwd, request);
    assertItemKey(key);
    const fromRun = env.WORKFLOW_ID ? readCallingNode(env.WORKFLOW_ID, env) : null;
    const change: ItemChange = await host.deps.store.recordItemChange({
      projectKey,
      key,
      change: request.change,
      fromRun,
    });
    if (json) await writeJsonLine(change);
    else console.log(`Item ${key}'s change is ${change.change}.`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json)
      await writeJsonLine({
        ok: false,
        error: error instanceof NoRunItemError ? 'no_item' : message,
      });
    else console.error(`Error: ${message}`);
    return 1;
  }
}
