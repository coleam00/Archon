import type { DagNode, IncludeDirective, LoopGroupNode } from '../schemas';
import {
  isIncludeDirective,
  isLoopGroupNode,
  isWaitNode,
  loopGroupSoleTerminalSink,
} from '../schemas';
import { KNOWN_DAG_NODE_KEYS, KNOWN_NODE_NESTED_KEYS } from '../schemas/dag-node';
import type { NestedKeySpec } from '../schemas/dag-node';
import {
  KNOWN_WORKFLOW_KEYS,
  KNOWN_WORKFLOW_NESTED_KEYS,
  WORKFLOW_ONLY_KEYS,
} from '../schemas/workflow';
import { OUTPUT_REF_SOURCE } from '../output-ref';
import { getLog } from './log';

/**
 * The node's `id` for messages, falling back to its 1-based position when the
 * id is missing or blank (the schema reports that separately as an error).
 */
export function nodeIdForMessages(raw: unknown, index: number): string {
  const rawId =
    raw !== null && typeof raw === 'object' && 'id' in raw
      ? String((raw as Record<string, unknown>).id)
      : '';
  return rawId.trim() || `#${String(index + 1)}`;
}

/**
 * Guidance for a key the engine drops, appended to the unknown-key warning.
 * (A node-level `interactive`, the #2213 report, never gets here: it is a loop
 * setting outside a loop, which `dagNodeSchema` rejects.)
 */
function unknownNodeKeyHint(key: string): string {
  if (WORKFLOW_ONLY_KEYS.has(key)) {
    return ` ('${key}' is valid at workflow level, not on individual nodes.)`;
  }
  return '';
}

/**
 * Record one unknown-key warning, both for callers and for the run-time log.
 *
 * `id` is the bare node or workflow id — a stable value a log consumer can
 * filter on. `label` is its human rendering (it may carry a breadcrumb, e.g.
 * `Node 'refine' → loop_group node 'check'`) and appears only inside the
 * message prose, never as a structured field.
 */
function pushUnknownKeyWarning(
  id: string,
  label: string,
  key: string,
  hint: string,
  event: string,
  warnings: string[]
): void {
  const message = `${label}: unknown key '${key}' will be ignored.${hint}`;
  warnings.push(message);
  // `warnings` is how the author hears about this: `validate`, `workflow list`,
  // `workflow run` (stderr), the API, and the run's `workflow_parse_warnings`
  // event all read it. Every parse warning in this file is also logged at debug, not
  // warn: discovery parses every workflow on each list or run, so a warn line
  // would repeat for workflows the operator did not ask about (#3444).
  getLog().debug({ id, key, warning: message }, event);
}

/**
 * Warn about keys Zod silently stripped from a nested config object, recursing
 * through the sub-objects `spec` describes. `keyPath` is the dotted prefix that
 * locates the key inside the node (e.g. `loop_group.`).
 */
function collectUnknownConfigKeys(
  raw: unknown,
  spec: NestedKeySpec,
  id: string,
  label: string,
  keyPath: string,
  event: string,
  warnings: string[]
): void {
  if (spec.kind === 'array') {
    if (!Array.isArray(raw)) return;
    raw.forEach((entry, i) => {
      collectUnknownConfigKeys(
        entry,
        spec.entry,
        id,
        label,
        `${keyPath}${String(i)}.`,
        event,
        warnings
      );
    });
    return;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return;
  const obj = raw as Record<string, unknown>;

  if (spec.kind === 'record') {
    for (const [entryKey, entryValue] of Object.entries(obj)) {
      collectUnknownConfigKeys(
        entryValue,
        spec.entry,
        id,
        label,
        `${keyPath}${entryKey}.`,
        event,
        warnings
      );
    }
    return;
  }

  for (const key of Object.keys(obj)) {
    if (!spec.keys.has(key)) {
      pushUnknownKeyWarning(id, label, `${keyPath}${key}`, '', event, warnings);
      continue;
    }
    const child = spec.children?.get(key);
    if (child) {
      collectUnknownConfigKeys(obj[key], child, id, label, `${keyPath}${key}.`, event, warnings);
    }
  }
}

/**
 * Warn about unknown keys on a raw node that Zod silently stripped (#2213).
 * Catches misplaced workflow-level keys (`worktree:` on a command node),
 * typos (`contxt:` instead of `context:`), and the same mistakes one level down
 * inside `approval:` / `retry:` / `loop:` / `agents:`.
 *
 * Recurses into a `loop_group` body: those entries are full DAG nodes parsed by
 * the same schema, so they strip unknown keys just as silently.
 */
export function collectUnknownNodeKeys(
  raw: unknown,
  id: string,
  label: string,
  warnings: string[]
): void {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return;
  const obj = raw as Record<string, unknown>;

  for (const key of Object.keys(obj)) {
    if (!KNOWN_DAG_NODE_KEYS.has(key)) {
      pushUnknownKeyWarning(
        id,
        label,
        key,
        unknownNodeKeyHint(key),
        'node_unknown_key_ignored',
        warnings
      );
      continue;
    }
    const nested = KNOWN_NODE_NESTED_KEYS.get(key);
    if (nested) {
      collectUnknownConfigKeys(
        obj[key],
        nested,
        id,
        label,
        `${key}.`,
        'node_unknown_key_ignored',
        warnings
      );
    }
  }

  const group = obj.loop_group;
  if (group === null || typeof group !== 'object' || Array.isArray(group)) return;
  const body = (group as Record<string, unknown>).nodes;
  if (!Array.isArray(body)) return;
  body.forEach((bodyNode: unknown, i: number) => {
    const bodyId = nodeIdForMessages(bodyNode, i);
    collectUnknownNodeKeys(bodyNode, bodyId, `${label} → loop_group node '${bodyId}'`, warnings);
  });
}

/**
 * A condition-skipped dependency is neither a success nor a failure, so a
 * `none_failed_min_one_success` node whose ONLY dependency has a `when:` skips
 * whenever that condition is false (#3783). Two or more conditional dependencies
 * are usually mutually exclusive branches where one always runs, so they are not
 * flagged. This judges the authored graph, not the expanded one: expansion copies
 * an include's `when:` onto the block's entry nodes, where a whole block skipping
 * together is the intent rather than a mistake.
 */
export function collectConditionalJoinWarnings(
  nodes: readonly (DagNode | IncludeDirective)[],
  warnings: string[]
): void {
  const conditional = new Set(nodes.filter(node => node.when !== undefined).map(node => node.id));
  for (const node of nodes) {
    const [dependency, ...rest] = node.depends_on ?? [];
    if (
      node.trigger_rule === 'none_failed_min_one_success' &&
      dependency !== undefined &&
      rest.length === 0 &&
      conditional.has(dependency)
    ) {
      warnings.push(
        `Node '${node.id}': its only dependency '${dependency}' has a 'when', and ` +
          "'none_failed_min_one_success' needs a successful dependency, so this node skips " +
          `whenever '${dependency}' is condition-skipped. To run after an optional gate, also ` +
          "depend on an unconditional node that runs before it, or use 'all_done' to run even after " +
          'a failure. See /reference/workflow-language/#trigger_rule-values.'
      );
    }
    if (!isIncludeDirective(node) && isLoopGroupNode(node)) {
      collectConditionalJoinWarnings(node.loop_group.nodes, warnings);
    }
  }
}

/**
 * Loop-group sink-shape warnings, judged against the EXPANDED node graph (#2756).
 *
 * The check below reads resolved nodes only — `depends_on` edges and node kinds —
 * never the raw YAML, so they describe the graph the executor will run rather than
 * what the author typed. That is the point: an `include:` is a legal `loop_group`
 * body entry, and before expansion it is an opaque target name no sink check can
 * classify, so a composed terminal sink is invisible at parse time. This therefore
 * runs once per workflow AFTER `expandWorkflowIncludes`, from the discovery site
 * that pairs warnings with the expanded definition (`workflow-discovery/expand-scope.ts`) — a
 * directly-authored sink keeps its id and its verdict through expansion, so it
 * still warns exactly once.
 */
export function collectLoopGroupSinkWarnings(
  nodes: readonly (DagNode | IncludeDirective)[],
  warnings: string[]
): void {
  for (const node of nodes) {
    if (isIncludeDirective(node) || !isLoopGroupNode(node)) continue;

    // An `include:` is already gone from the body here — expansion replaced it with the
    // block's namespaced nodes, which is what makes a composed terminal sink visible to
    // these checks at all. The body type still admits one, so it stays a participant in
    // the sink count and is never itself classified as a pause.
    const soleSink = loopGroupSoleTerminalSink(node.loop_group.nodes);
    collectTerminalPauseCompletionWarning(node, soleSink, warnings);
    collectLoopGroupSinkWarnings(node.loop_group.nodes, warnings);
  }
}

function collectTerminalPauseCompletionWarning(
  node: LoopGroupNode,
  soleSink: DagNode | IncludeDirective | undefined,
  warnings: string[]
): void {
  // An attention wait that is the body's sole terminal sink (any other
  // placement is a load error in `validateDagStructure`). The group's own
  // 'until_bash' is the completion channel, and it either reads the pause's
  // '$<id>.output' or it doesn't. If it doesn't, the answer is recorded but never
  // consulted for completion — the loop just runs to max_iterations, silently
  // ignoring every answer. Structural check (does the until_bash string reference
  // the pause's node id), not prose-sniffing. A pause with its own `when:` is exempt:
  // when it skips it has no output, so an until_bash reading it would fail the
  // group (#4043).
  if (
    soleSink !== undefined &&
    !isIncludeDirective(soleSink) &&
    isWaitNode(soleSink) &&
    soleSink.wait.attention !== undefined &&
    soleSink.when === undefined
  ) {
    const untilBash = node.loop_group.until_bash;
    const untilBashRefsPause =
      untilBash !== undefined &&
      Array.from(untilBash.matchAll(new RegExp(OUTPUT_REF_SOURCE, 'g'))).some(
        m => m[1] === soleSink.id
      );
    if (!untilBashRefsPause) {
      const pauseRef = `$${soleSink.id}.output`;
      const message =
        `Node '${soleSink.id}': this pause is the loop_group's terminal sink, but ` +
        `'loop_group.until_bash' does not reference '${pauseRef}' — the answer is ` +
        'recorded but never consulted for completion, so the loop only ends via ' +
        `max_iterations. Declare 'until_bash' checking '${pauseRef}' (e.g. ` +
        `'decision=${pauseRef}.decision; [ "$decision" = "approve" ]') so the answer ` +
        'drives completion.';
      warnings.push(message);
      getLog().debug(
        { id: soleSink.id, warning: message },
        'loop_group_pause_completion_not_referenced'
      );
    }
  }
}

/**
 * Detect unknown workflow-level keys, and unknown keys inside the nested
 * workflow-level configs (#2213)
 */
export function collectUnknownWorkflowKeys(
  raw: Record<string, unknown>,
  workflowName: string,
  warnings: string[]
): void {
  const workflowLabel = `Workflow '${workflowName}'`;
  for (const key of Object.keys(raw)) {
    if (!KNOWN_WORKFLOW_KEYS.has(key)) {
      const hint = KNOWN_DAG_NODE_KEYS.has(key)
        ? ` ('${key}' is valid on individual nodes, not at workflow level.)`
        : '';
      pushUnknownKeyWarning(
        workflowName,
        workflowLabel,
        key,
        hint,
        'workflow_unknown_key_ignored',
        warnings
      );
      continue;
    }
    const nested = KNOWN_WORKFLOW_NESTED_KEYS.get(key);
    if (nested) {
      collectUnknownConfigKeys(
        raw[key],
        nested,
        workflowName,
        workflowLabel,
        `${key}.`,
        'workflow_unknown_key_ignored',
        warnings
      );
    }
  }
}
