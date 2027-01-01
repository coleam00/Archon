/**
 * The `archon-attention` skill: how an agent works an install's attention over MCP, as one
 * in-memory file map. `SKILL.md` is prose, imported as text so a compiled binary embeds it,
 * followed by a section on each kind of attention item generated from the kinds' own
 * descriptions and the answer rule. Each operation `operate_read` or `operate_write` runs has
 * its own reference, generated from the operator table, so what one operation takes and returns
 * is a small read that names the tool that runs it, and none drifts. A result schema too long for
 * that is a second file beside the reference, which then outlines the result. An operation with a
 * tool of its own has no reference: that tool's `inputSchema` in `tools/list` is its input, and a
 * reference would be a second, disagreeing copy (the wait's bound is the tool's, not core's).
 *
 * This module also owns which MCP tool runs each operation a model may call, because the skill
 * and `/mcp` must agree on it: the server's tools read it, and so do the skill's references.
 *
 * This map is the skill's one source: `/mcp` serves it as skill resources, and
 * `archon skill export` and `GET /mcp/skills/archon-attention.tar.gz` deliver
 * `attentionSkillTree()` as files, for clients that load skills from a folder.
 */
import { z } from 'zod';
import {
  attentionQueueItemVariants,
  type AttentionQueueItem,
} from '@archon/workflows/attention-queue';
import {
  modelOperationNames,
  operationResultSchema,
  operationToolDescription,
  toolInputSchema,
} from '../orchestrator/operation-tools';
import { kindTakesAnswer } from './attention-items';
import { operatorOperations, type OperatorOperationName } from './operator-operations';
import { resultOutline } from './result-outline';
import skill from './attention-skill/SKILL.md' with { type: 'text' };

/** The skill's name: its folder, its `skill://` URIs and its SKILL.md frontmatter `name`. */
export const ATTENTION_SKILL_NAME = 'archon-attention';

/**
 * The MCP tools that each run one operation, by tool name, in the order an operator calls them.
 * The `operate` tools do not run these operations.
 */
export const OWN_TOOL_OPERATIONS = {
  attention_list: 'attentionFeed',
  attention_wait: 'attentionFeed',
  attention_get: 'attentionGet',
  attention_claim: 'attentionClaim',
  attention_answer: 'attentionAnswer',
  attention_release: 'attentionRelease',
  whoami: 'operatorWhoami',
} as const satisfies Readonly<Record<string, OperatorOperationName>>;

/**
 * The two tools that run every other operation a model may call, by name: each runs the
 * operations on one side of the table's `readOnly`.
 */
export const OPERATE_READS = { operate_read: true, operate_write: false } as const;
export type OperateToolName = keyof typeof OPERATE_READS;

const ownToolOperations: ReadonlySet<string> = new Set(Object.values(OWN_TOOL_OPERATIONS));

/** The operations a model may call, without a tool of their own, whose `readOnly` is `readOnly`. */
function operateNames(readOnly: boolean): [OperatorOperationName, ...OperatorOperationName[]] {
  const [first, ...rest] = modelOperationNames(operatorOperations).filter(
    name => !ownToolOperations.has(name) && operatorOperations[name].readOnly === readOnly
  );
  if (first === undefined)
    throw new Error(`No operation a model may call has readOnly ${String(readOnly)}.`);
  return [first, ...rest];
}

/** The operations each `operate` tool runs. */
export const OPERATE_NAMES: {
  readonly [T in OperateToolName]: readonly [OperatorOperationName, ...OperatorOperationName[]];
} = { operate_read: operateNames(true), operate_write: operateNames(false) };

/** The MCP tools that run operation `name`; none for one a model may not call. */
export function mcpToolsOf(name: string): string[] {
  const own = Object.entries(OWN_TOOL_OPERATIONS)
    .filter(([, operation]) => operation === name)
    .map(([tool]) => tool);
  if (own.length > 0) return own;
  return Object.entries(OPERATE_NAMES)
    .filter(([, names]) => (names as readonly string[]).includes(name))
    .map(([tool]) => tool);
}

/** Where the skill keeps an operation's reference, under the skill's folder. */
export function operationReferencePath(name: string): string {
  return `references/operations/${name}.md`;
}

/** Where the skill keeps an operation's full result schema when its reference only outlines it. */
function operationResultPath(name: string): string {
  return `references/operations/${name}.result.md`;
}

/** The most characters a reference may have: a longer file is no longer a small, single read. */
const REFERENCE_LIMIT = 16 * 1024;

/** One line per kind of item: what it is, and whether an operator answers it. */
function kindsSection(): string {
  const lines = Object.entries(attentionQueueItemVariants).map(([kind, schema]) => {
    const description = z.globalRegistry.get(schema)?.description;
    // A kind without a description would be served with no meaning; the skill tests read this.
    if (description === undefined)
      throw new Error(`The attention kind ${kind} has no description.`);
    const answer = kindTakesAnswer(kind as AttentionQueueItem['kind'])
      ? 'Takes an answer: claim it, then answer it or release it, if you may act for the run behind it.'
      : 'Takes no answer: attention_claim and attention_answer refuse it with `takes_no_answer`; it closes as this line says.';
    return `- \`${kind}\`: ${description} ${answer}`;
  });
  return ['## The kinds of item', '', ...lines].join('\n');
}

/** A file of the skill: its text and its `resources/list` description. */
interface SkillFile {
  text: string;
  description: string;
}

/**
 * One operation's reference, by its path: what it does, who may use it, the tool that runs it, its
 * input schema and its result schema. When the result schema would take the reference past
 * `REFERENCE_LIMIT`, the reference outlines the result and names a second file with the schema.
 */
function operationFiles(name: OperatorOperationName, tool: OperateToolName): [string, SkillFile][] {
  const operation = operatorOperations[name];
  const path = operationReferencePath(name);
  const description = `How to call ${name} and what it returns: ${operation.http.summary}`;
  const head = [
    `# ${name}`,
    '',
    operationToolDescription(operation),
    '',
    `Run it with ${tool}.`,
    '',
    '## Input',
    '',
    '```json',
    JSON.stringify(toolInputSchema(operation), null, 2),
    '```',
    '',
    '## Result',
    '',
  ];
  // Compact: indented, several references would pass the limit on white space alone.
  const schema = [
    'The fields beside `"ok": true` in the reply, as JSON Schema:',
    '',
    '```json',
    JSON.stringify(operationResultSchema(operation)),
    '```',
    '',
  ];
  const whole = [...head, ...schema].join('\n');
  if (whole.length <= REFERENCE_LIMIT) return [[path, { text: whole, description }]];

  const resultPath = operationResultPath(name);
  const outline = [
    'The fields beside `"ok": true` in the reply; `?` marks one a result can lack:',
    '',
    ...resultOutline(operation.result).map(({ field, holds }) => `- \`${field}\`: ${holds}`),
    '',
    `The full JSON Schema is in \`${resultPath}\`.`,
    '',
  ];
  return [
    [path, { text: [...head, ...outline].join('\n'), description }],
    [
      resultPath,
      {
        text: [`# The result of ${name}`, '', ...schema].join('\n'),
        description: `The full result schema of ${name}`,
      },
    ],
  ];
}

/** Every file of the skill, by its path under the skill's folder, with its `resources/list` description. */
export function attentionSkillFiles(): Map<string, SkillFile> {
  const files = new Map<string, SkillFile>([
    [
      'SKILL.md',
      {
        text: `${skill.trimEnd()}\n\n${kindsSection()}\n`,
        description:
          "How to work an Archon install's attention over MCP, and how to order work and follow it",
      },
    ],
  ]);
  for (const tool of Object.keys(OPERATE_NAMES) as OperateToolName[])
    for (const name of OPERATE_NAMES[tool])
      for (const [path, file] of operationFiles(name, tool)) files.set(path, file);
  return files;
}

/**
 * The skill as files to write: each file's text, by its path under a folder named after the
 * skill, the layout every client that loads skills from disk expects.
 */
export function attentionSkillTree(): Record<string, string> {
  return Object.fromEntries(
    [...attentionSkillFiles()].map(([path, { text }]) => [`${ATTENTION_SKILL_NAME}/${path}`, text])
  );
}
