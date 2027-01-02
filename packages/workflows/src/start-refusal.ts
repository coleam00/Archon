import type { JsonValue } from './output-ref';
import { RunPreflightRefusedError } from './run-preflight-refusal';
import { itemInputKey, unsuppliedItemInputs } from './run-result';
import { isLoopNode, isWaitNode, type DagNode, type ResolvedWorkflow } from './schemas';
import type { WorkflowRun } from './schemas/workflow-run';

/**
 * Why {@link itemlessStartRefusal} refuses a pending row, or undefined when the start may
 * proceed. Binding preparation refuses a top-level start before any run exists, so admission's
 * call before the claim covers a `workflow:` child, whose start skips preparation; admission
 * refuses the row (`refuseStart`). A refusal that needs other state (branch reuse, the resource
 * hold) is decided where that state lives.
 */
export function pendingStartRefusal(
  workflow: ResolvedWorkflow,
  run: WorkflowRun,
  startInputs: Readonly<Record<string, JsonValue>> | undefined
): string | undefined {
  return itemlessStartRefusal(
    workflow,
    { child: run.parent_run_id !== null, hasItem: run.item_id !== null },
    startInputs
  )?.text;
}

/** Why a start is refused. */
export interface StartRefusal {
  text: string;
}

/** The two facts about a start that decide whether it needs an item it does not have. */
interface ItemStart {
  /** A `workflow:` child, which carries no item of its own. */
  child: boolean;
  hasItem: boolean;
}

/**
 * The one place that decides whether a start needs an item it does not have, from its
 * workflow and its complete start `$INPUTS` (`resolveRunStartInputs`), and says why.
 * Undefined when the start may proceed.
 */
export function itemlessStartRefusal(
  workflow: ResolvedWorkflow,
  start: ItemStart,
  startInputs: Readonly<Record<string, JsonValue>> | undefined
): StartRefusal | undefined {
  return (
    itemResultWithoutItem(workflow, start, 'asks') ??
    itemResultWithoutItem(workflow, start, 'waits') ??
    resultInputWithoutItem(workflow, start, startInputs)
  );
}

/**
 * A workflow that declares `returns.asks` or `returns.waits` leaves them on the run's item,
 * so a top-level run of it with no item is refused. A `workflow:` child carries no item and
 * opens neither, so it is not refused. A store without items refuses the item at creation,
 * so they are refused there before a run starts.
 */
function itemResultWithoutItem(
  workflow: ResolvedWorkflow,
  start: ItemStart,
  key: 'asks' | 'waits'
): StartRefusal | undefined {
  const field = workflow.result?.[key];
  if (field === undefined || start.child || start.hasItem) return undefined;
  return {
    text: `Workflow '${workflow.name}' declares returns.${key} '${field}', so it runs on an item: start it on an item (on the CLI: \`--item <key>\`)`,
  };
}

/**
 * A `result_of` or `history_of` input the run was not supplied is read from its item, so a run with no item
 * is refused unless every such input is supplied. A `workflow:` child carries no item, so its
 * parent must pass such an input through `with:`. Judged on the inputs the fill reads, so a
 * value from the project's pack settings counts as supplied on every kind of start.
 */
function resultInputWithoutItem(
  workflow: ResolvedWorkflow,
  start: ItemStart,
  startInputs: Readonly<Record<string, JsonValue>> | undefined
): StartRefusal | undefined {
  if (start.hasItem) return undefined;
  const [first] = unsuppliedItemInputs(workflow, startInputs);
  if (first === undefined) return undefined;
  const [input, spec] = first;
  return {
    text: `Workflow '${workflow.name}' reads input '${input}' from ${itemInputKey(spec)} '${spec.workflow}', which resolves from the run's item: start it on an item (on the CLI: \`--item <key>\`), or supply '${input}'`,
  };
}

/** A workflow that cannot run in a container. */
class ContainerStartRefusedError extends RunPreflightRefusedError {}

/**
 * Refuse a container start of a workflow with a `wait:` node, in a loop body too: a server
 * that continues the run at its wait cannot reach the container. Preparation calls this
 * before a run or a container exists; the engine calls it for every container dispatch.
 */
export function assertContainerStartable(workflow: ResolvedWorkflow): void {
  if (!containsWait(workflow.nodes)) return;
  throw new ContainerStartRefusedError(
    `Workflow '${workflow.name}' has a \`wait:\` node, which is not supported in a container. Run it without the container, or remove the wait.`
  );
}

function containsWait(nodes: readonly DagNode[]): boolean {
  return nodes.some(
    node => isWaitNode(node) || (isLoopNode(node) && containsWait(node.loop.nodes))
  );
}
