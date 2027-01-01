/** How Archon spells `item get`, the read of one item, for an operator to run next. */
import type { ProjectRef } from './project-ref';
import { projectFlag } from './schemas/registered-project';
import { shellWord } from '@archon/paths/shell-word';

/**
 * The command that reads an item whole: the item a run is on, by the run's id, or an item by its
 * project (by id while it is registered) and key, so it works from any directory. An item whose
 * key is not known leaves it to the reader, as `projectFlag` does a project.
 */
export function getItemCommand(
  of:
    | { run: string }
    | {
        item?: { projectKey: string; key?: string };
        project: Pick<ProjectRef, 'codebaseId'> | null;
      }
): string {
  if ('run' in of) return `archon item get --run ${of.run}`;
  const key = of.item?.key;
  return `archon item get ${projectFlag(of)} --item ${key === undefined ? '<key>' : shellWord(key)}`;
}
