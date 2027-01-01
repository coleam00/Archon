/**
 * How Archon tells an operator to read one item: the operation (`itemGet`) and its CLI spelling.
 * The operation's declaration lives in core, which this package cannot import; core checks both
 * names against it at compile time (`operator-declarations/item.ts`), and the flags in a test
 * (`operation-names.test.ts`).
 */
import type { ProjectRef } from './project-ref';
import { projectFlag } from './schemas/registered-project';
import { shellWord } from '@archon/paths/shell-word';

/** The operation that reads one item whole. */
export const ITEM_GET_OPERATION = 'itemGet';

/** The CLI words of `ITEM_GET_OPERATION`. */
export const ITEM_GET_CLI_COMMAND = ['item', 'get'] as const;

/** An item whose project or key may not be known. */
interface NamedItem {
  item?: { projectKey: string; key?: string };
  project: Pick<ProjectRef, 'codebaseId'> | null;
}

/**
 * The command that reads an item whole: the item a run is on, by the run's id, or an item by its
 * project (by id while it is registered) and key, so it works from any directory. An item whose
 * key is not known leaves it to the reader, as `projectFlag` does a project.
 */
export function getItemCommand(of: { run: string } | NamedItem): string {
  const command = `archon ${ITEM_GET_CLI_COMMAND.join(' ')}`;
  if ('run' in of) return `${command} --run ${of.run}`;
  const key = of.item?.key;
  return `${command} ${projectFlag(of)} --item ${key === undefined ? '<key>' : shellWord(key)}`;
}

/** Where the ids of an item's rulings or links are read, for whoever must name one. */
export const itemReadListsIds = (
  what: 'rulings' | 'links',
  of: NamedItem = { project: null }
): string =>
  `${ITEM_GET_OPERATION} lists an item's ${what} with their ids (on the CLI: \`${getItemCommand(of)}\`)`;
