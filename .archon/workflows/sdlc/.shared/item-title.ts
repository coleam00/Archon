/**
 * What an issue's item is called: `#<number> <issue title>`, set through the engine's
 * title operation (`recordTitle` of `archon:script`), so every surface that lists the
 * item's runs can say which issue they are on without reading the forge.
 */

import { type ItemRead, recordTitle } from 'archon:script';
import { itemKey } from './workitem.ts';

/**
 * Title the run's item after the issue as the forge reports it now. `recordTitle` writes
 * only the run's own item, so a run on another item, or none, titles nothing: an intake
 * run can claim another issue than the one its item is for. A title that already reads
 * this way is left alone, so a later run rewrites it only after a rename.
 */
export function titleIssueItem(on: ItemRead['item'] | undefined, number: number, title: string): void {
  const wanted = `#${String(number)} ${title}`;
  if (on?.key !== itemKey(number) || on.title === wanted) return;
  recordTitle(wanted);
}
