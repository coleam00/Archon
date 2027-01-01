/** How Archon spells `item end` for an operator to run next. */
import type { ProjectRef } from './project-ref';
import { projectFlag } from './schemas/registered-project';
import { shellWord } from '@archon/paths/shell-word';

/**
 * The command that ends an attention item's item, naming its project (by id while it is
 * registered) and key, so it works from any directory and ends no other project's item of the
 * same key. Every surface that offers the end takes it from here.
 */
export function endItemCommand(
  item: { projectKey: string; key: string },
  project: Pick<ProjectRef, 'codebaseId'> | null
): string {
  return `archon item end ${projectFlag({ item, project })} --item ${shellWord(item.key)} --reason <why> --as <name>`;
}
