/**
 * Every item of a project, work orders and items with no run included: the one read the Board's columns,
 * decision strip, work orders, Merged column, Table and Set aside strip, the Overview's
 * numbers and the Needs you tab all count from. One cache key, so opening one page after
 * another reads once, and the server places the project's items once per page load.
 */
import { ITEM_STATES, listItems, type ItemRead } from '../skills/items';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';

export function useBoardItems(projectId: string): {
  data: ItemRead[] | undefined;
  error: Error | undefined;
} {
  const { data, error } = useEntity<ItemRead[]>(K.boardOrders(projectId), () =>
    listItems(projectId, ITEM_STATES)
  );
  return { data, error };
}
