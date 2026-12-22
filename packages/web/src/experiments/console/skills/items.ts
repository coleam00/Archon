import type { components } from '@/lib/api.generated';
import { requestJson } from '../lib/http';

/** An item as a list holds it; `standing` says where it is and whether it is open. */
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

/** Every item of a project, run or not, standing in one of `states`, most recently active first. */
export async function listItems(
  projectId: string,
  states: readonly ItemState[]
): Promise<ItemRead[]> {
  const list = await requestJson('/api/item/list', 'post', {
    body: { project: projectId, state: [...states] },
  });
  return list.items;
}

/** A pack's stages, in the order work flows through them, as the project has it installed. */
export async function getPackGraph(projectId: string, pack: string): Promise<PackGraph> {
  return requestJson('/api/packs/{pack}/graph', 'get', {
    params: { pack },
    query: { codebaseId: projectId },
  });
}

export type Observing = components['schemas']['Observing'];

/** What the install reads for event bindings without webhooks, and the watcher's last pass. */
export async function getObserving(): Promise<Observing> {
  return requestJson('/api/observing', 'get');
}
