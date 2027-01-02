import type { components } from '@/lib/api.generated';
import { requestJson } from '../lib/http';

/**
 * An item as the window lists it; `standing` says where it is and whether it is open. A read of
 * one item (`getItem`) has the same fields and more.
 */
export type ItemRead = components['schemas']['WindowItem'];
export type PackGraph = components['schemas']['PackGraph'];

export type ItemState = ItemRead['standing']['state'];

// Every standing state, for a read that keeps them all; a new state fails the build.
export const ITEM_STATES = Object.keys({
  running: true,
  waiting: true,
  queued: true,
  failed: true,
  stopped: true,
  done: true,
  resting: true,
} satisfies Record<ItemState, true>) as ItemState[];

// The read lists the items with a run started in a window; this one holds every item that has
// a run. An item with no run is in no window: a work order shows its runless members itself.
const EVERY_ITEM = '1970-01-01';

/**
 * Every item of a project that has a run, standing in one of `states`, most recently active
 * first, in one request: paging a read by state places every item again for each page.
 */
export async function listItems(
  projectId: string,
  states: readonly ItemState[]
): Promise<ItemRead[]> {
  const window = await requestJson('/api/items/window', 'get', {
    query: { project: projectId, states: states.join(','), since: EVERY_ITEM, all: 'true' },
  });
  return window.items;
}

/** One item of a project, read whole, whether or not it has a run. */
export async function getItem(projectId: string, key: string): Promise<ItemRead> {
  return requestJson('/api/item/get', 'post', { body: { project: projectId, item: key } });
}

/** A pack's stages, in the order work flows through them, as the project has it installed. */
export async function getPackGraph(projectId: string, pack: string): Promise<PackGraph> {
  return requestJson('/api/packs/{pack}/graph', 'get', {
    params: { pack },
    query: { codebaseId: projectId },
  });
}

export type Observing = components['schemas']['Observing'];

/** The last pass the installed wake watcher recorded. */
export async function getObserving(): Promise<Observing> {
  return requestJson('/api/observing', 'get');
}

export type EventList = components['schemas']['EventListResult'];

/** A project's event bindings and fire-only bindings, as `archon event list` reads them. */
export async function listEvents(project: string): Promise<EventList> {
  return requestJson('/api/event/list', 'get', { query: { project } });
}
