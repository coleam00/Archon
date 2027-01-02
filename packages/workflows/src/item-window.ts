/**
 * The read of a project's items over a window (`workflow items`, `GET /api/items/window`,
 * `items()` in `archon:script`): the items with one of their own runs started in the
 * window, each read as `readItem` reads it but for usage: a run's `spend` is its stored total.
 * Paged by item id under an opaque cursor that pins the window, so following it returns each
 * remaining item once; or, with `all`, every item of the window in one answer.
 */
import { z } from 'zod';
import {
  windowItemSchema,
  placeItem,
  readInstallFacts,
  type ItemReadSource,
  type ItemRecord,
  type WindowItem,
} from './item-read';
import { MetricsQueryError, resolveMetricsWindow } from './metrics';
import { ITEM_STANDING_STATES, type ItemStanding } from './item-standing';
import type { WorkflowItem } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';

export const ITEM_WINDOW_DEFAULT_LIMIT = 20;
export const ITEM_WINDOW_MAX_LIMIT = 100;

/**
 * `items` holds every run of each item, not only those that started in the window: a
 * per-item figure such as rounds per merged item needs the item's whole history.
 */
const count = z.number().int();
// One count per standing state; `satisfies` fails the build when a state is added without one.
export const itemStateTotalsSchema = z.object({
  running: count,
  waiting: count,
  queued: count,
  failed: count,
  stopped: count,
  done: count,
  resting: count,
} satisfies Record<ItemStanding['state'], z.ZodNumber>);

export const itemWindowSchema = z.object({
  window: z.object({ since: z.string().datetime(), until: z.string().datetime() }),
  items: z.array(windowItemSchema),
  /** Pass as `after` to read the next page; null on the last one. */
  next: z.string().nullable(),
  /**
   * With `states` or `pack` in the query: how many items of the window (of that pack, when
   * named) stand in each state, whatever the page holds. Null without either.
   */
  totals: itemStateTotalsSchema.nullable(),
});
export type ItemWindow = z.infer<typeof itemWindowSchema>;

/**
 * A first page names its window (`since` and `until` in `archon metrics` syntax, both
 * optional); a later page names only the cursor it follows.
 *
 * `states` keeps the items whose `standing.state` is one of them. `pack` keeps the items
 * that count for that pack (`standing.pack`). With either, every item of the
 * window is placed, the page comes most recently active first (when its standing run ended,
 * or started), and the answer carries `totals`. A cursor does not carry them, so each page
 * names them again.
 *
 * Ordering a placed read needs every item placed, so each page of one places the whole
 * window again, and following its pages to the end costs the square of the item count.
 * `all` answers every item of the window in one answer, `next` null, so a reader that wants
 * them all places each item once. It is refused with `after` or `limit`.
 */
export interface ItemWindowQuery {
  since?: string;
  until?: string;
  limit?: number;
  after?: string;
  states?: readonly ItemStanding['state'][];
  pack?: string;
  all?: boolean;
}

/** The query cannot be answered as given; surfaces report it as a refusal, not a failure. */
export class ItemWindowQueryError extends Error {}

const cursorSchema = z.strictObject({
  project: z.string(),
  since: z.string().datetime(),
  until: z.string().datetime(),
  after: z.string(),
  /** How many items of a placed read (`states`, `pack`) precede the page; `after` is then unused. */
  offset: z.number().int().nonnegative().optional(),
});

function encodeCursor(cursor: z.infer<typeof cursorSchema>): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

function decodeCursor(text: string, projectKey: string): z.infer<typeof cursorSchema> {
  let parsed: z.ZodSafeParseResult<z.infer<typeof cursorSchema>>;
  try {
    parsed = cursorSchema.safeParse(JSON.parse(Buffer.from(text, 'base64url').toString('utf8')));
  } catch {
    throw new ItemWindowQueryError('after is not a cursor this read returned');
  }
  if (!parsed.success) throw new ItemWindowQueryError('after is not a cursor this read returned');
  if (parsed.data.project !== projectKey)
    throw new ItemWindowQueryError('after is a cursor for another project');
  return parsed.data;
}

interface ResolvedQuery {
  since: Date;
  until: Date;
  afterItemId: string | null;
  offset: number;
  /** How many items the answer holds at most; null for every item (`all`). */
  limit: number | null;
}

/** How many items the answer holds at most; null with `all`, which takes no cursor or limit. */
function resolveLimit(query: ItemWindowQuery): number | null {
  if (query.all === true) {
    if (query.after !== undefined || query.limit !== undefined)
      throw new ItemWindowQueryError('all answers every item at once; do not pass after or limit');
    return null;
  }
  const limit = query.limit ?? ITEM_WINDOW_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > ITEM_WINDOW_MAX_LIMIT)
    throw new ItemWindowQueryError(
      `limit must be a whole number from 1 to ${String(ITEM_WINDOW_MAX_LIMIT)}`
    );
  return limit;
}

function resolveQuery(query: ItemWindowQuery, projectKey: string, now: Date): ResolvedQuery {
  const limit = resolveLimit(query);
  if (query.after !== undefined) {
    if (query.since !== undefined || query.until !== undefined)
      throw new ItemWindowQueryError(
        'after carries its window; do not pass since or until with it'
      );
    const cursor = decodeCursor(query.after, projectKey);
    return {
      since: new Date(cursor.since),
      until: new Date(cursor.until),
      afterItemId: cursor.after,
      offset: cursor.offset ?? 0,
      limit,
    };
  }
  try {
    return { ...resolveMetricsWindow(query, now), afterItemId: null, offset: 0, limit };
  } catch (error) {
    if (error instanceof MetricsQueryError) throw new ItemWindowQueryError(error.message);
    throw error;
  }
}

export interface ItemWindowSource extends ItemReadSource {
  store: ItemReadSource['store'] & Pick<IWorkflowStore, 'listItemsInWindow'>;
}

type Install = Awaited<ReturnType<typeof readInstallFacts>>;

/** Every item a store listing holds, in id order, read a page at a time. */
export async function everyItem(
  list: (page: { afterItemId: string | null; limit: number }) => Promise<WorkflowItem[]>
): Promise<WorkflowItem[]> {
  const items: WorkflowItem[] = [];
  for (;;) {
    const listed = await list({
      afterItemId: items.at(-1)?.id ?? null,
      limit: ITEM_WINDOW_MAX_LIMIT,
    });
    items.push(...listed);
    if (listed.length < ITEM_WINDOW_MAX_LIMIT) return items;
  }
}

/** Every item of the window. */
const listWindow = (
  source: ItemWindowSource,
  range: { projectKey: string; since: Date; until: Date }
): Promise<WorkflowItem[]> =>
  everyItem(page => source.store.listItemsInWindow({ ...range, ...page }));

/** Place `item`; items are never deleted, so one the store listed is still there. */
export async function placed(source: ItemReadSource, item: WorkflowItem, install: Install) {
  const place = await placeItem(source, item, install);
  if (place === null) throw new Error(`Item '${item.key}' was listed but not found`);
  return place;
}

type Place = Awaited<ReturnType<typeof placed>>;

/**
 * Every one of `candidates` placed, which costs a few reads each: `totals` counts them (those
 * of `filter.pack`, when named) by state, and `kept` holds those `filter` keeps, most recently
 * active first (when the standing run ended, or started). The window read (`states`, `pack`)
 * and the list of a project's items (`item-list.ts`) both place many items here.
 */
export async function placeItems(
  source: ItemReadSource,
  candidates: readonly WorkflowItem[],
  filter: Pick<ItemWindowQuery, 'states' | 'pack'>,
  install: Install
): Promise<{ kept: Place[]; totals: Record<ItemStanding['state'], number> }> {
  const totals = Object.fromEntries(ITEM_STANDING_STATES.map(state => [state, 0])) as Record<
    ItemStanding['state'],
    number
  >;
  const kept: { place: Place; at: number }[] = [];
  for (const item of candidates) {
    const place = await placed(source, item, install);
    if (filter.pack !== undefined && place.standing.pack !== filter.pack) continue;
    totals[place.standing.state] += 1;
    if (filter.states === undefined || filter.states.includes(place.standing.state))
      kept.push({
        place,
        at: (place.run?.completed_at ?? place.run?.started_at)?.getTime() ?? 0,
      });
  }
  // Stable, so items that tie keep the store's id order.
  kept.sort((a, b) => b.at - a.at);
  return { kept: kept.map(({ place }) => place), totals };
}

/**
 * One page of the project's items in the window, or every item with `all`. What the install
 * holds for every item is read once an answer. Without `states` or `pack` the page follows
 * the store's id order and reads only its own items; with one, see `ItemWindowQuery`.
 */
export async function readItemWindow(
  source: ItemWindowSource,
  projectKey: string,
  query: ItemWindowQuery,
  now: Date = new Date()
): Promise<ItemWindow> {
  const { since, until, afterItemId, offset, limit } = resolveQuery(query, projectKey, now);
  const window = { since: since.toISOString(), until: until.toISOString() };
  const cursor = (after: string, next?: number): string =>
    encodeCursor({
      project: projectKey,
      ...window,
      after,
      ...(next === undefined ? {} : { offset: next }),
    });
  const install = await readInstallFacts(source);
  if (query.states !== undefined || query.pack !== undefined) {
    const candidates = await listWindow(source, { projectKey, since, until });
    const { kept, totals } = await placeItems(source, candidates, query, install);
    // Only the page's items are read whole.
    const end = limit === null ? kept.length : offset + limit;
    const items: WindowItem[] = [];
    for (const place of kept.slice(offset, end)) items.push(await place.read());
    return { window, items, next: end < kept.length ? cursor('', end) : null, totals };
  }
  const listed =
    limit === null
      ? await listWindow(source, { projectKey, since, until })
      : await source.store.listItemsInWindow({
          projectKey,
          since,
          until,
          afterItemId,
          limit: limit + 1,
        });
  const items: WindowItem[] = [];
  for (const item of listed.slice(0, limit ?? undefined))
    items.push(await (await placed(source, item, install)).read());
  const last = limit !== null && listed.length > limit ? listed[limit - 1] : undefined;
  return { window, items, next: last === undefined ? null : cursor(last.id), totals: null };
}

/** The record of every item of the window (`ItemRecord`), for a figure over all of them. */
export async function readWindowRecords(
  source: ItemWindowSource,
  projectKey: string,
  range: Pick<ItemWindowQuery, 'since' | 'until'>,
  now: Date = new Date()
): Promise<{ window: ItemWindow['window']; items: ItemRecord[] }> {
  const { since, until } = resolveQuery({ ...range, all: true }, projectKey, now);
  const install = await readInstallFacts(source);
  const items: ItemRecord[] = [];
  for (const item of await listWindow(source, { projectKey, since, until }))
    items.push(await (await placed(source, item, install)).record());
  return { window: { since: since.toISOString(), until: until.toISOString() }, items };
}
