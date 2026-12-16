/**
 * The `archon-attention` skill, served over MCP through the skills extension
 * (`io.modelcontextprotocol/skills`). `SKILL.md` is prose, imported as text so a compiled
 * binary embeds it; `references/operations.md` is generated from the operator table, so every
 * operation `operate` accepts is listed with its permission and input schema, and none drifts.
 */
import { memorySkillFiles, SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import {
  operationToolDescription,
  toolInputSchema,
} from '@archon/core/orchestrator/operation-tools';
import { operationNames } from '@archon/core/operations/operation';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import skill from './skill/SKILL.md' with { type: 'text' };

export const MCP_SKILL_NAME = 'archon-attention';

/** Every operation, its description and its input schema, as `operate` takes it. */
export function operationsReference(): string {
  const sections = operationNames(operatorOperations).map(name => {
    const operation = operatorOperations[name];
    return [
      `## ${name}`,
      '',
      operationToolDescription(operation),
      '',
      '```json',
      JSON.stringify(toolInputSchema(operation), null, 2),
      '```',
    ].join('\n');
  });
  return [
    '# Archon operations',
    '',
    'Each operation `operate` runs, by name, with what it does, who may use it and its input schema.',
    '',
    ...sections,
  ].join('\n\n');
}

let catalog: Promise<SkillCatalog> | undefined;

/**
 * The skill catalog, built once. `strict`: a skill the extension would only warn about is an
 * error, so a broken bundled skill fails every MCP request rather than serving half a skill.
 */
export function mcpSkillCatalog(): Promise<SkillCatalog> {
  catalog ??= SkillCatalog.load(
    memorySkillFiles({
      [`${MCP_SKILL_NAME}/SKILL.md`]: skill,
      [`${MCP_SKILL_NAME}/references/operations.md`]: operationsReference(),
    }),
    { strict: true }
  );
  return catalog;
}
