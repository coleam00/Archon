import { z } from 'zod';
import type { DagNode, IncludeDirective } from '../schemas';
import { isComposeFanOutNode, isIncludeDirective, isLoopGroupNode } from '../schemas';
import { NODE_ASKS_PROPERTY } from '../schemas/dag-node-base';
import { dagNodeSchema } from '../schemas/dag-node';
import { ignoredFieldsForNode } from '../schemas/node-ignored-fields';
import { nodeDisplaySchema } from '../schemas/display';
import type { NodeLoadProblem } from '../schemas/workflow';
import { getLog } from './log';
import {
  collectLoopUntilDeprecationWarnings,
  collectSignalCompletesWithoutInteractiveWarnings,
  collectUnknownNodeKeys,
  nodeIdForMessages,
} from './parse-warnings';

/**
 * Format a Zod validation error issue into a human-readable string for a named node.
 */
function formatNodeIssue(id: string, issue: z.ZodIssue): NodeLoadProblem {
  const pathStr = issue.path.length > 0 ? `'${issue.path.join('.')}' ` : '';
  const ownerId = issue.code === 'custom' ? issue.params?.nodeId : undefined;
  const nodeId = typeof ownerId === 'string' && ownerId ? ownerId : id;
  return { nodeId, message: `Node '${nodeId}': ${pathStr}${issue.message}` };
}

function composedCheckoutError(
  node: DagNode | IncludeDirective,
  raw: Record<string, unknown>,
  id: string
): string | undefined {
  // `mutates_checkout:` is workflow-level, so Zod strips a misplaced node-level value
  // before superRefine runs. A composed block, fanned out or not, runs inside the
  // composing run and shares its checkout, so the declaration belongs to that run.
  if (isIncludeDirective(node) && raw.mutates_checkout !== undefined) {
    return `Node '${id}': 'mutates_checkout' is not supported on an include node: a composed block shares the run's single checkout, so concurrency safety is the composing workflow's to declare. Set it at workflow level, or use a 'workflow:' node when you want a separate governed run.`;
  }
  if (isComposeFanOutNode(node) && raw.mutates_checkout !== undefined) {
    return `Node '${id}': 'mutates_checkout' is not supported on a composed fan-out node: its instances run inside this run and share its checkout. Set 'fan_out.max_parallel: 1' to run them one at a time, or use a 'workflow:' fan-out for separate governed runs.`;
  }
  return undefined;
}

/**
 * The engine defines the `asks` property of a node that declares `asks: true`, so an authored
 * one is refused, in loop bodies too. Only an authored node is checked: an expanded or
 * resolved one carries the engine's property.
 */
function authoredAsksPropertyError(node: DagNode | IncludeDirective): string | undefined {
  if (isIncludeDirective(node)) return undefined;
  if (isLoopGroupNode(node)) {
    for (const body of node.loop_group.nodes) {
      const error = authoredAsksPropertyError(body);
      if (error !== undefined) return error;
    }
  }
  const properties = node.output_format?.properties;
  if (
    node.asks === true &&
    properties !== null &&
    typeof properties === 'object' &&
    Object.hasOwn(properties, NODE_ASKS_PROPERTY)
  )
    return `Node '${node.id}': asks: true — the engine defines the '${NODE_ASKS_PROPERTY}' property; remove it from output_format`;
  return undefined;
}

function collectIgnoredFieldWarnings(
  node: DagNode | IncludeDirective,
  raw: Record<string, unknown>,
  id: string,
  warnings: string[]
): void {
  // parseWarnings owns author-facing diagnostics; the structured log observes the
  // same message for operators without becoming a second classification path.
  const nonAiNode = ignoredFieldsForNode(node);
  if (!nonAiNode) return;
  const presentAiFields = nonAiNode.fields.filter(f => raw[f] !== undefined);
  if (presentAiFields.length === 0) return;
  const quoted = presentAiFields.map(f => `'${f}'`).join(', ');
  const plural = presentAiFields.length > 1;
  const message =
    nonAiNode.type === 'include'
      ? `Node '${id}': ${quoted} ${plural ? 'are' : 'is'} ignored and will have no effect ` +
        '(an include attaches a sub-graph and does not reconfigure it; declare the ' +
        `${plural ? 'fields' : 'field'} on the included nodes instead)`
      : `Node '${id}': ${quoted} ${plural ? 'are' : 'is'} not supported on this node type ` +
        `(${nonAiNode.type}) — ${plural ? 'they are' : 'it is'} ignored at run time.`;
  warnings.push(message);
  getLog().debug(
    { id: node.id, fields: presentAiFields, warning: message },
    `${nonAiNode.type}_node_ai_fields_ignored`
  );
}

/**
 * The raw node with its `display:` made safe to parse, and the same for each loop body node.
 * Words never stop a run, so nothing here refuses the node: an unknown display key is
 * stripped, and a malformed block (a missing label, a nested typo) is dropped, each with a
 * warning naming the node. An include expands into the included workflow's nodes, so its label
 * would name no node anyone runs and is dropped too; an include with `fan_out:` stays one node
 * and keeps its own. The caller's object is never changed.
 */
function withNodeWords(raw: unknown, index: number, label: string, warnings: string[]): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  let node = raw as Record<string, unknown>;
  const id = nodeIdForMessages(raw, index);
  const where = label === '' ? `Node '${id}'` : `${label} → loop_group node '${id}'`;
  const group = node.loop_group;
  if (group !== null && typeof group === 'object' && !Array.isArray(group)) {
    const body = (group as Record<string, unknown>).nodes;
    if (Array.isArray(body))
      node = {
        ...node,
        loop_group: {
          ...group,
          nodes: body.map((bodyNode: unknown, i) => withNodeWords(bodyNode, i, where, warnings)),
        },
      };
  }
  if (node.display === undefined) return node;
  const { display, ...withoutDisplay } = node;
  if (node.include !== undefined && node.fan_out === undefined) {
    warnings.push(
      `${where}: 'display' is ignored on an include node: it expands into the included workflow's nodes. Put 'display:' on those nodes instead.`
    );
    return withoutDisplay;
  }
  let words = display;
  if (words !== null && typeof words === 'object' && !Array.isArray(words)) {
    const unknown = Object.keys(words).filter(key => !Object.hasOwn(nodeDisplaySchema.shape, key));
    for (const key of unknown) warnings.push(`${where}: unknown display key '${key}' is ignored`);
    words = Object.fromEntries(Object.entries(words).filter(([key]) => !unknown.includes(key)));
  }
  const parsed = nodeDisplaySchema.safeParse(words);
  if (!parsed.success) {
    warnings.push(
      `${where}: display is invalid and ignored, expected { label, text? } (${z.prettifyError(parsed.error)})`
    );
    return withoutDisplay;
  }
  return { ...withoutDisplay, display: parsed.data };
}

/**
 * Validate and parse a single DAG node from raw YAML, recording schema errors
 * and author-facing warnings.
 */
function parseDagNode(
  raw: unknown,
  index: number,
  errors: NodeLoadProblem[],
  warnings: string[]
): DagNode | IncludeDirective | null {
  // Extract id early for error messages (may be empty/invalid — schema will catch it)
  const id = nodeIdForMessages(raw, index);

  const result = dagNodeSchema.safeParse(raw);
  if (!result.success) {
    for (const issue of result.error.issues) {
      errors.push(formatNodeIssue(id, issue));
    }
    return null;
  }

  const node = result.data;

  const nodeError =
    composedCheckoutError(node, raw as Record<string, unknown>, id) ??
    authoredAsksPropertyError(node);
  if (nodeError !== undefined) {
    errors.push({ nodeId: id, message: nodeError });
    return null;
  }
  collectUnknownNodeKeys(raw, id, `Node '${id}'`, warnings);
  collectLoopUntilDeprecationWarnings(node, id, warnings);
  collectSignalCompletesWithoutInteractiveWarnings(node, id, warnings);

  collectIgnoredFieldWarnings(node, raw as Record<string, unknown>, id, warnings);

  return node;
}

/**
 * Parse every raw node, or the combined validation error when any node fails, with each
 * node's problems. The warnings collected here are the start of the workflow's parse warnings.
 */
export function parseDagNodes(
  rawNodes: readonly unknown[],
  filename: string
):
  | { nodes: (DagNode | IncludeDirective)[]; warnings: string[] }
  | { error: string; problems: NodeLoadProblem[] } {
  const validationErrors: NodeLoadProblem[] = [];
  const warnings: string[] = [];
  const nodes = rawNodes
    .map((n: unknown, i: number) =>
      parseDagNode(withNodeWords(n, i, '', warnings), i, validationErrors, warnings)
    )
    .filter((n): n is DagNode | IncludeDirective => n !== null);

  if (nodes.length !== rawNodes.length) {
    getLog().debug({ filename, validationErrors }, 'dag_node_validation_failed');
    return {
      error: `DAG node validation failed: ${validationErrors.map(p => p.message).join('; ')}`,
      problems: validationErrors,
    };
  }
  return { nodes, warnings };
}
