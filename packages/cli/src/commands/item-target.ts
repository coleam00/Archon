/**
 * The item an item write names: `--item <key>` in the project of the checkout (or the
 * selected chat project), or `--item-of <run-id>`, the item the run's root is on, in its
 * own project. `archon:script` writes through `--item-of`, so a script that changes
 * directory still writes on its own run's item and on no other project's.
 */
import type { CliReaders } from '../utils/command-host';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { readRunItemId } from '@archon/workflows/item-of-run';
import { projectRefForCodebase } from '@archon/core/operations/attention-queue';
import { findCodebaseForCheckoutPath } from '@archon/core/services/codebase-checkout-resolver';
import { writeJsonLine } from '../utils/stdout';
import { inheritedWorkflowCodebase } from './workflow-shared';
import type { PlainExit } from '../utils/exit-codes';

export type ItemTarget = { readonly item: string } | { readonly itemOf: string };

/** `--item-of` named a run that is on no item, or no run at all; refused before any write. */
export class NoRunItemError extends Error {
  constructor(readonly runId: string) {
    super(`Run '${runId}' is not on an item.`);
    this.name = 'NoRunItemError';
  }
}

/**
 * Report a failed item write and return its exit code: with `--json`, the fixed code
 * `refusalCode` gives a refusal a caller acts on, else the message.
 */
export async function itemWriteFailed(
  error: unknown,
  json: boolean | undefined,
  refusalCode: (error: unknown) => string | undefined = noItemCode
): Promise<PlainExit> {
  const message = error instanceof Error ? error.message : String(error);
  if (json) await writeJsonLine({ ok: false, error: refusalCode(error) ?? message });
  else console.error(`Error: ${message}`);
  return 1;
}

const noItemCode = (error: unknown): string | undefined =>
  error instanceof NoRunItemError ? 'no_item' : undefined;

export async function resolveItemTarget(
  host: CliReaders,
  cwd: string,
  target: ItemTarget
): Promise<{ projectKey: string; key: string }> {
  if ('itemOf' in target) {
    const item = await resolveRunItem(host, target.itemOf);
    return { projectKey: item.projectKey, key: item.key };
  }
  const selected = await inheritedWorkflowCodebase(host);
  const codebase = selected ?? (await findCodebaseForCheckoutPath(cwd, host.records.codebases));
  if (!codebase) throw new Error('--item names an item in one registered project.');
  return { projectKey: projectRefForCodebase(codebase).key, key: target.item };
}

/** The item the run's root is on, as `--item-of` names it. */
export async function resolveRunItem(host: CliReaders, runId: string): Promise<WorkflowItem> {
  const { store } = host.deps;
  // The root's item, the same walk `readItemOfRun` and the open-work inbox use.
  const itemId = await readRunItemId(store, runId);
  const item = itemId === null ? null : await store.getItem(itemId);
  if (!item) throw new NoRunItemError(runId);
  const selected = await inheritedWorkflowCodebase(host);
  if (selected && projectRefForCodebase(selected).key !== item.projectKey)
    throw new Error(
      'This operation is outside the selected chat project. Use /setproject to change projects.'
    );
  return item;
}
