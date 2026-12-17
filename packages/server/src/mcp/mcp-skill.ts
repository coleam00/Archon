/**
 * The `archon-attention` skill, served over MCP through the skills extension
 * (`io.modelcontextprotocol/skills`) from one in-memory file map. `SKILL.md` is prose, imported
 * as text so a compiled binary embeds it, followed by a section on each kind of attention item
 * generated from the kinds' own descriptions and core's answer rule. Each operation an `operate`
 * tool runs has its own reference, generated from the operator table, so one operation's input
 * reads whole in a small read, names the tool that runs it, and none drifts. An operation with a
 * tool of its own has no reference: its tool's `inputSchema` in `tools/list` is its input, and a
 * reference would be a second, disagreeing copy (the wait's bound is the tool's, not core's).
 *
 * The map is served through a `SkillSource` rather than `SkillCatalog`: the catalog lists only
 * `SKILL.md` in `resources/list`, and a client that shows the skill only as resources (Claude
 * Code does) would not find the references. `listResources` lists every file.
 */
import type { Resource } from '@modelcontextprotocol/server';
import { type Skill, skillEntry, SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { z } from 'zod';
import {
  operationToolDescription,
  toolInputSchema,
} from '@archon/core/orchestrator/operation-tools';
import { kindTakesAnswer } from '@archon/core/operations/attention-items';
import {
  operatorOperations,
  type OperatorOperationName,
} from '@archon/core/operations/operator-operations';
import {
  attentionQueueItemVariants,
  type AttentionQueueItem,
} from '@archon/workflows/attention-queue';
import { OPERATE_TOOLS, operationReferencePath } from './mcp-tools';
import skill from './skill/SKILL.md' with { type: 'text' };

export const MCP_SKILL_NAME = 'archon-attention';

/** The URI of a file of the skill, by its path under the skill's folder. */
function skillFileUri(path: string): string {
  return `skill://${MCP_SKILL_NAME}/${path}`;
}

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

/** One operation's reference: what it does, who may use it, the tool that runs it, and its input schema. */
function operationReference(name: OperatorOperationName, tool: string): string {
  const operation = operatorOperations[name];
  return [
    `# ${name}`,
    '',
    operationToolDescription(operation),
    '',
    `Run it with ${tool}.`,
    '',
    '```json',
    JSON.stringify(toolInputSchema(operation), null, 2),
    '```',
    '',
  ].join('\n');
}

/** Every file of the skill, by its path under the skill's folder, with its `resources/list` description. */
function skillFiles(): Map<string, { text: string; description: string }> {
  const files = new Map([
    [
      'SKILL.md',
      {
        text: `${skill.trimEnd()}\n\n${kindsSection()}\n`,
        description: "How to work an Archon install's attention over MCP",
      },
    ],
  ]);
  for (const [tool, { names }] of Object.entries(OPERATE_TOOLS))
    for (const name of names)
      files.set(operationReferencePath(name), {
        text: operationReference(name, tool),
        description: `The ${name} operation's input schema: ${operatorOperations[name].http.summary}`,
      });
  return files;
}

async function buildSkill(): Promise<SkillsExtension> {
  const files = skillFiles();
  // Validates the frontmatter and computes each file's digest and size.
  const entry: Skill = await skillEntry(
    MCP_SKILL_NAME,
    Object.fromEntries([...files].map(([path, { text }]) => [path, text]))
  );
  if (entry.uri !== skillFileUri('SKILL.md'))
    throw new Error(`The skill entry is at ${entry.uri}, not ${skillFileUri('SKILL.md')}.`);
  const byUri = new Map([...files].map(([path, file]) => [skillFileUri(path), { path, ...file }]));
  const mimeType = 'text/markdown';
  return new SkillsExtension({
    strict: true,
    source: {
      list: async () => ({ skills: [entry] }),
      get: async uri => (uri === entry.uri ? entry : undefined),
      read: async uri => {
        const file = byUri.get(uri);
        return file === undefined ? undefined : { text: file.text, mimeType };
      },
      listResources: async (): Promise<Resource[]> =>
        [...byUri].map(([uri, { path, text, description }]) => ({
          uri,
          name: path,
          description,
          mimeType,
          size: Buffer.byteLength(text),
        })),
    },
  });
}

let built: Promise<SkillsExtension> | undefined;

/**
 * The skill, built once. `strict`: a skill the extension would only warn about is an error,
 * so a broken bundled skill fails every MCP request rather than serving half a skill.
 */
export function mcpSkill(): Promise<SkillsExtension> {
  built ??= buildSkill();
  return built;
}
