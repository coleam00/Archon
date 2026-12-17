/**
 * The `archon-attention` skill: how an agent works an install's attention over MCP, as one
 * in-memory file map. `SKILL.md` is prose, imported as text so a compiled binary embeds it,
 * followed by a section on each kind of attention item generated from the kinds' own
 * descriptions and the answer rule. Each operation `operate` runs has its own reference,
 * generated from the operator table, so one operation's input reads whole in a small read and
 * none drifts.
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
  operationToolDescription,
  toolInputSchema,
} from '../orchestrator/operation-tools';
import { kindTakesAnswer } from './attention-items';
import { operatorOperations } from './operator-operations';
import skill from './attention-skill/SKILL.md' with { type: 'text' };

/** The skill's name: its folder, its `skill://` URIs and its SKILL.md frontmatter `name`. */
export const ATTENTION_SKILL_NAME = 'archon-attention';

/**
 * The operations `operate` runs: every entry a model may call. Its description, its `name`
 * and the skill's operation references all list these.
 */
export const OPERATE_NAMES = modelOperationNames(operatorOperations);

/** Where the skill keeps an operation's reference, under the skill's folder. */
export function operationReferencePath(name: string): string {
  return `references/operations/${name}.md`;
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

/** One operation's reference: what it does, who may use it, and its input schema. */
function operationReference(name: (typeof OPERATE_NAMES)[number]): string {
  const operation = operatorOperations[name];
  return [
    `# ${name}`,
    '',
    operationToolDescription(operation),
    '',
    '```json',
    JSON.stringify(toolInputSchema(operation), null, 2),
    '```',
    '',
  ].join('\n');
}

/** Every file of the skill, by its path under the skill's folder, with its `resources/list` description. */
export function attentionSkillFiles(): Map<string, { text: string; description: string }> {
  const files = new Map([
    [
      'SKILL.md',
      {
        text: `${skill.trimEnd()}\n\n${kindsSection()}\n`,
        description: "How to work an Archon install's attention over MCP",
      },
    ],
  ]);
  for (const name of OPERATE_NAMES)
    files.set(operationReferencePath(name), {
      text: operationReference(name),
      description: `The ${name} operation's input schema: ${operatorOperations[name].http.summary}`,
    });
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
