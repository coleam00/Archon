/**
 * The asks and waits a workflow declares with `returns: { node, asks: <property>, options?,
 * names?, other?, waits: <property> }` and node `asks: true`: the engine's schemas added to
 * the nodes that write them, and the asks and waits a completed run leaves, read from its
 * returns node when it is about to complete. The schemas and their checks live in
 * `schemas/item-ask.ts` and `schemas/item-wait.ts`.
 */
import type { AuthoredDagNode, AuthoredNode, NodeOutput, WorkflowRun } from './schemas';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { isRecord } from '@archon/paths/record';
import { attachAskValidator, readAskValidator } from './compiled-command';
import { isIncludeDirective, isLoopGroupNode } from './schemas/node-guards';
import type { WorkflowDefinition } from './schemas/workflow';
import { itemAsksContract, parseItemAsks, type ItemAsk } from './schemas/item-ask';
import { NODE_ASKS_PROPERTY } from './schemas/dag-node-base';
import type { AskDeclaration } from './schemas/ask-option';
import { itemWaitsJsonSchema, parseItemWaits, type ItemWait } from './schemas/item-wait';
import { outputRefText, resolveNodeOutputField } from './output-ref';

/**
 * The workflow with the engine's asks and waits schemas added as required properties: to its
 * returns node's `output_format` for `returns.asks` and `returns.waits`, and as `asks` to
 * every node that declares `asks: true`, loop bodies included. Unchanged when it declares
 * none of these. Idempotent. Leave conflicting returns properties for dispatch to reject
 * when an in-memory workflow bypasses the loader.
 */
export function withEngineResultSchemas<
  W extends Pick<WorkflowDefinition, 'returns' | 'result'> & {
    readonly nodes: readonly AuthoredNode[];
  },
>(workflow: W): W {
  const nodes = withNodeResultSchemas(workflow.nodes, workflow.result, workflow.returns);
  return nodes === workflow.nodes ? workflow : { ...workflow, nodes };
}

/** Only the top level has a returns node. Loop bodies inherit the run's ask declaration. */
function withNodeResultSchemas(
  nodes: readonly AuthoredNode[],
  declaration: WorkflowDefinition['result'],
  returns?: string
): readonly AuthoredNode[] {
  const next = nodes.map(node => {
    if (isIncludeDirective(node)) return node;
    if (isLoopGroupNode(node)) {
      const body = withNodeResultSchemas(node.loop_group.nodes, declaration);
      return body === node.loop_group.nodes
        ? node
        : { ...node, loop_group: { ...node.loop_group, nodes: body } };
    }
    if (node.output_format === undefined) return node;

    const returned = node.id === returns ? declaration : undefined;
    const asks = node.asks || returned?.asks;
    let format = node.output_format;
    if (asks !== undefined) format = withAskField(format, asks, declaration);
    if (returned?.waits !== undefined && propertiesOf(format)[returned.waits] === undefined)
      format = withRequiredField(format, returned.waits, itemWaitsJsonSchema(node));
    return format === node.output_format ? node : { ...node, output_format: format };
  });
  return next.every((node, index) => node === nodes[index]) ? nodes : next;
}

type NodeOutputFormat = NonNullable<AuthoredDagNode['output_format']>;

function propertiesOf(format: NodeOutputFormat): Record<string, unknown> {
  return isRecord(format.properties) ? format.properties : {};
}

/**
 * An included asks: true node takes the running workflow's declaration. Replace that
 * field's validator and projection together, retaining any other inherited ask fields.
 */
function withAskField(
  format: NodeOutputFormat,
  asks: true | string,
  declaration: AskDeclaration | undefined
): NodeOutputFormat {
  const field = asks === true ? NODE_ASKS_PROPERTY : asks;
  const { validator, jsonSchema } = itemAsksContract(declaration);
  const existing = propertiesOf(format)[field];
  const matches = isDeepStrictEqual(existing, jsonSchema);
  if (asks !== true && existing !== undefined && !matches) return format;
  const bound = readAskValidator(format);
  if (matches && bound && Object.hasOwn(bound.shape, field)) return format;
  const updated = withRequiredField(format, field, jsonSchema);
  attachAskValidator(updated, z.object({ ...bound?.shape, [field]: validator }));
  return updated;
}

// Strict providers require every property. An empty list means there are none.
function withRequiredField(
  format: NodeOutputFormat,
  field: string,
  schema: Record<string, unknown>
): NodeOutputFormat {
  const required: unknown[] = Array.isArray(format.required) ? format.required : [];
  return {
    ...format,
    properties: { ...propertiesOf(format), [field]: schema },
    required: required.includes(field) ? required : [...required, field],
  };
}

export type CompletedAsksReading =
  /** The run opens no asks: its workflow declares none, or it is a child run. */
  | { readonly kind: 'none' }
  /** The run's asks, possibly none: a declaring run that leaves none still replaces its open set. */
  | { readonly kind: 'asks'; readonly asks: readonly ItemAsk[] }
  | { readonly kind: 'invalid'; readonly error: string };

/**
 * The asks a run completes with. Only a top-level run opens asks: a `workflow:` child has
 * no item of its own, so its asks stay data in the result it hands its parent. A returns
 * node that was skipped opens nothing and replaces nothing, so asks an earlier run left stay
 * open. A completed one with the property absent leaves none. A value that is not a list of asks
 * is invalid: the run fails naming the field instead of completing.
 */
export function readCompletedAsks(
  workflow: Pick<WorkflowDefinition, 'returns' | 'result' | 'name'>,
  run: Pick<WorkflowRun, 'parent_run_id'>,
  nodeOutputs: ReadonlyMap<string, NodeOutput>
): CompletedAsksReading {
  const field = workflow.result?.asks;
  const returns = workflow.returns;
  if (field === undefined || returns === undefined || run.parent_run_id !== null)
    return { kind: 'none' };
  const output = nodeOutputs.get(returns);
  // A returns node that did not complete said nothing about asks: the open set stays as
  // it is. Only a completed node that leaves none replaces it with nothing.
  if (output?.state !== 'completed') return { kind: 'none' };
  const subject = `Workflow '${workflow.name}' returns.asks '${field}' on node '${returns}'`;
  let value: unknown;
  try {
    const resolution = resolveNodeOutputField(
      output,
      returns,
      field,
      outputRefText(returns, field)
    );
    value = resolution.kind === 'value' ? resolution.value : undefined;
  } catch (error) {
    return { kind: 'invalid', error: `${subject} could not be read: ${(error as Error).message}` };
  }
  if (value === undefined || value === null) return { kind: 'asks', asks: [] };
  const parsed = parseItemAsks(value, workflow.result);
  return 'problem' in parsed
    ? { kind: 'invalid', error: `${subject}: ${parsed.problem}` }
    : { kind: 'asks', asks: parsed.asks };
}

export type CompletedWaitsReading =
  /** The run opens no waits: its workflow declares none, or it is a child run. */
  | { readonly kind: 'none' }
  /** The run's waits, possibly none: a declaring run that leaves none still replaces its open set. */
  | { readonly kind: 'waits'; readonly waits: readonly ItemWait[] }
  | { readonly kind: 'invalid'; readonly error: string };

/**
 * The waits a run completes with, by the rules `readCompletedAsks` reads asks: only a
 * top-level run opens them, a returns node that did not complete replaces nothing, an absent
 * value leaves none, and a value that is not a list of waits fails the run.
 */
export function readCompletedWaits(
  workflow: Pick<WorkflowDefinition, 'returns' | 'result' | 'name'>,
  run: Pick<WorkflowRun, 'parent_run_id'>,
  nodeOutputs: ReadonlyMap<string, NodeOutput>
): CompletedWaitsReading {
  const field = workflow.result?.waits;
  const returns = workflow.returns;
  if (field === undefined || returns === undefined || run.parent_run_id !== null)
    return { kind: 'none' };
  const output = nodeOutputs.get(returns);
  if (output?.state !== 'completed') return { kind: 'none' };
  const subject = `Workflow '${workflow.name}' returns.waits '${field}' on node '${returns}'`;
  let value: unknown;
  try {
    const resolution = resolveNodeOutputField(
      output,
      returns,
      field,
      outputRefText(returns, field)
    );
    value = resolution.kind === 'value' ? resolution.value : undefined;
  } catch (error) {
    return { kind: 'invalid', error: `${subject} could not be read: ${(error as Error).message}` };
  }
  if (value === undefined || value === null) return { kind: 'waits', waits: [] };
  const parsed = parseItemWaits(value);
  return 'problem' in parsed
    ? { kind: 'invalid', error: `${subject}: ${parsed.problem}` }
    : { kind: 'waits', waits: parsed.waits };
}

/** The asks and waits a completed run leaves on its item, each present when declared. */
export interface CompletedItemFacts {
  readonly asks?: readonly ItemAsk[];
  readonly waits?: readonly ItemWait[];
}

/**
 * The asks and waits a run completes with, or the first that is not of its declared form,
 * with the site the run's failure is logged under. Each is present, even empty, whenever
 * the run declares it: the completing write replaces the open set.
 */
export function readCompletedItemFacts(
  workflow: Pick<WorkflowDefinition, 'returns' | 'result' | 'name'>,
  run: Pick<WorkflowRun, 'parent_run_id'>,
  nodeOutputs: ReadonlyMap<string, NodeOutput>
):
  | { readonly kind: 'facts'; readonly facts: CompletedItemFacts }
  | { readonly kind: 'invalid'; readonly error: string; readonly site: string } {
  const asks = readCompletedAsks(workflow, run, nodeOutputs);
  if (asks.kind === 'invalid') return { ...asks, site: 'dag.asks_invalid_fail' };
  const waits = readCompletedWaits(workflow, run, nodeOutputs);
  if (waits.kind === 'invalid') return { ...waits, site: 'dag.waits_invalid_fail' };
  return {
    kind: 'facts',
    facts: {
      ...(asks.kind === 'asks' ? { asks: asks.asks } : {}),
      ...(waits.kind === 'waits' ? { waits: waits.waits } : {}),
    },
  };
}
