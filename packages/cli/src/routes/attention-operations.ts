/**
 * Routes for the attention operations named by an item's ref: `workflow attention --ref`,
 * `workflow answer --ref` and `workflow withdraw`. The command reads the operation's own
 * flags and `--data-file`; a route only refuses what does not belong with a ref.
 */
import type { AttentionOperationName } from '@archon/core/operations/attention-operations';
import { fail } from './context';
import type { WorkflowRoute } from './workflow';

/** A positional or a run's `--occurrence` beside a ref is a mistake. */
export async function runAttentionOperation(
  route: WorkflowRoute,
  name: AttentionOperationName
): Promise<number> {
  const { positionals, values, json, commands } = route;
  if (positionals[2] !== undefined || values.occurrence !== undefined)
    return await fail(json, await commands.attentionOperationUsage(name));
  return await commands.attentionOperationCommand(route.host, name, values, json);
}

/** `workflow withdraw --ref <ref>`: close an ask, or the open waits a completed run left. */
export async function runWorkflowWithdraw(route: WorkflowRoute): Promise<number> {
  return await runAttentionOperation(route, 'withdraw');
}

/** The `workflow attention` flags that shape a list or a watch, not the read of one item. */
const LIST_FLAGS = [
  'project',
  'all',
  'label',
  'sort',
  'count-by',
  'since',
  'watch',
  'protocol',
  'notices',
  'after',
] as const;

/** `workflow attention --ref <ref>`: the open item a ref names. */
export async function runAttentionGet(route: WorkflowRoute): Promise<number> {
  const other = LIST_FLAGS.find(flag => route.values[flag] !== undefined);
  if (other !== undefined)
    return await fail(route.json, `--${other} does not apply with --ref: the ref names one item.`);
  return await runAttentionOperation(route, 'get');
}
