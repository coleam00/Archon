/**
 * The loop forms removed when `loop:` became the one loop, and each author's node written in
 * the new form. Works on the raw node: `dagNodeSchema` refuses an old form before it parses.
 */
import { stringify } from 'yaml';
import { LOOP_GROUP_NODE_AI_FIELDS, LOOP_TURN_FIELDS } from './node-ignored-fields';

type RawNode = Readonly<Record<string, unknown>>;

/** What an old loop ran itself, and its one body node owns now. */
const NODE_OWNED_SETTINGS = ['prompt', 'command', 'until_field'] as const;

/** The node fields that move from an old single-prompt loop to its body node. */
const MOVED_FIELDS: ReadonlySet<string> = new Set([
  ...LOOP_GROUP_NODE_AI_FIELDS,
  ...LOOP_TURN_FIELDS,
  'asks',
]);

/** The delay below which a node's `retry.delay_ms` is refused; an old loop allowed less. */
const MIN_RETRY_DELAY_MS = 1000;

const LOOP_PREV_OUTPUT = /\$LOOP_PREV_OUTPUT(?![A-Za-z0-9_])/g;

/** Body nodes that stay as they are print as a comment with their id. */
const UNCHANGED_MARK = '__unchanged_node__ ';
const UNCHANGED_LINE = new RegExp(`^(\\s*)- "?${UNCHANGED_MARK}(.*?)"?$`, 'gm');

function isRawNode(value: unknown): value is RawNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Why `node` is an old loop form, one message each, or none when it is not one. */
export function oldLoopProblems(node: RawNode): string[] {
  const problems: string[] = [];
  const converted = convertLoop(node);
  if (node.loop_group !== undefined) {
    problems.push(
      `'loop_group' is now 'loop': one loop repeats a list of nodes. ${shown(converted)}`
    );
  } else if (converted !== undefined) {
    const used = NODE_OWNED_SETTINGS.filter(key => isRawNode(node.loop) && key in node.loop);
    problems.push(
      `${used.map(key => `'loop.${key}'`).join(' and ')} ${used.length > 1 ? 'were' : 'was'} ` +
        `removed: a loop repeats the nodes under 'loop.nodes', and 'until_bash' reads their ` +
        `outputs. ${shown(converted)}`
    );
  }
  const loop = node.loop_group ?? node.loop;
  if (isRawNode(loop) && loop.nodes !== undefined) problems.push(...besideNodesProblems(loop));
  return problems;
}

/** `prompt`, `command` or `until_field` beside `nodes:`: what the author meant is not known. */
function besideNodesProblems(loop: RawNode): string[] {
  return NODE_OWNED_SETTINGS.filter(key => loop[key] !== undefined).map(key =>
    key === 'until_field'
      ? "'loop.until_field' was removed; read the field of the node that decides in 'until_bash', " +
        'e.g. \'stop=$<id>.output.<field>; [ "$stop" = true ]\''
      : `'loop.${key}' was removed; a loop with 'nodes' runs only those, so write the ${key} as a node under 'loop.nodes'`
  );
}

function shown(converted: RawNode | undefined): string {
  if (converted === undefined) return "Write its settings and 'nodes:' under one 'loop:'.";
  const yaml = stringify([converted], { lineWidth: 0 }).replace(
    UNCHANGED_LINE,
    (_line, indent: string, id: string) => `${indent}# node '${id}' as it is now`
  );
  return `Write this node as:\n${yaml.trimEnd()}\n`;
}

/** The raw node in the new form, or undefined when it is no old loop or has no clear reading. */
function convertLoop(node: RawNode): RawNode | undefined {
  const { loop, loop_group: group, ...fields } = node;
  if (isRawNode(group)) {
    if (loop !== undefined) return undefined;
    const settings = without(group, NODE_OWNED_SETTINGS);
    return {
      // They did nothing on a `loop_group:`, and its `loop:` would refuse them.
      ...without(fields, LOOP_TURN_FIELDS),
      loop: Array.isArray(group.nodes)
        ? { ...settings, nodes: group.nodes.map(convertBodyNode) }
        : settings,
    };
  }
  if (!isRawNode(loop) || loop.nodes !== undefined) return undefined;
  if (!NODE_OWNED_SETTINGS.some(key => loop[key] !== undefined)) return undefined;
  return convertSinglePrompt(fields, loop);
}

function convertBodyNode(body: unknown): unknown {
  if (!isRawNode(body)) return body;
  return convertLoop(body) ?? `${UNCHANGED_MARK}${String(body.id)}`;
}

function convertSinglePrompt(fields: RawNode, loop: RawNode): RawNode {
  const stepId = fields.id === 'step' ? 'turn' : 'step';
  const step: Record<string, unknown> = { id: stepId, ...turnSource(stepId, loop) };
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!MOVED_FIELDS.has(key)) kept[key] = value;
    // A scalar `fresh` or `shared` did nothing on the loop and would change the session here.
    else if (key !== 'context' || value === 'same' || isRawNode(value))
      step[key] = key === 'retry' ? convertRetry(value) : value;
  }
  const settings = without(loop, NODE_OWNED_SETTINGS);
  const untilBash = joinedCheck(stepId, loop);
  return {
    ...kept,
    loop: {
      ...settings,
      ...(untilBash !== undefined ? { until_bash: untilBash } : {}),
      nodes: [step],
    },
  };
}

/** The loop's `prompt` or `command`, with its previous output read by the body node's id. */
function turnSource(stepId: string, { prompt, command }: RawNode): RawNode {
  const text =
    typeof prompt === 'string'
      ? prompt.replace(LOOP_PREV_OUTPUT, () => `$LOOP_PREV.${stepId}.output`)
      : prompt;
  return {
    ...(text !== undefined ? { prompt: text } : {}),
    ...(command !== undefined ? { command } : {}),
  };
}

/** The old stop checks as one `until_bash`; the field came first, and its pass ran no script. */
function joinedCheck(stepId: string, { until_field: field, until_bash: check }: RawNode): unknown {
  if (typeof field !== 'string') return check;
  // Assigned first: validation warns about a quoted reference, because Archon quotes texts itself.
  const test = `stop=$${stepId}.output.${field.trim()}; [ "$stop" = true ]`;
  // Braces: without them `test || a=1; [ "$a" ]` runs the second command after a passing test.
  return typeof check === 'string' ? `${test} || {\n${check.trimEnd()}\n}\n` : test;
}

function convertRetry(retry: unknown): unknown {
  if (!isRawNode(retry)) return retry;
  return typeof retry.delay_ms === 'number' && retry.delay_ms < MIN_RETRY_DELAY_MS
    ? { ...retry, delay_ms: MIN_RETRY_DELAY_MS }
    : retry;
}

function without(record: RawNode, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
}
