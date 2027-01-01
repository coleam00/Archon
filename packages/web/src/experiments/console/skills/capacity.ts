import { requestJson } from '../lib/http';
import type { components } from '@/lib/api.generated';

export type CapacityListResult = components['schemas']['CapacityListResult'];
export type CapacitySetResult = components['schemas']['CapacitySetResult'];

/**
 * Every resource admission knows: its limit and where it comes from, the runs holding it,
 * the paused runs waiting for it and the starts queued on it, and every provider attempt holding
 * capacity, as `archon capacity list` reads them.
 */
export function listCapacity(): Promise<CapacityListResult> {
  return requestJson('/api/capacity/list', 'get');
}

/**
 * Set how many runs a resource admits at once in the install config; the server then drains
 * its host, so a queued start that now fits starts. A refusal (not an admin, a limit that is
 * not a positive whole number, a config that does not read) rejects with its message.
 */
export function setCapacity(resource: string, limit: number): Promise<CapacitySetResult> {
  return requestJson('/api/capacity/set', 'post', { body: { resource, limit } });
}
