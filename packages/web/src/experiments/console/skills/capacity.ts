import { requestJson } from '../lib/http';
import type { components } from '@/lib/api.generated';

export type ListCapacityResponse = components['schemas']['ListCapacityResponse'];
export type SetCapacityResponse = components['schemas']['SetCapacityResponse'];

/**
 * Every resource admission knows: its limit and where it comes from, the runs holding it and
 * the starts queued on it, as `archon capacity list` reads them.
 */
export function listCapacity(): Promise<ListCapacityResponse> {
  return requestJson('/api/capacity', 'get');
}

/**
 * Set how many runs a resource admits at once in the install config; the server then drains
 * its host, so a queued start that now fits starts. A refusal (not an admin, a limit that is
 * not a positive whole number, a config that does not read) rejects with its message.
 */
export function setCapacity(resource: string, limit: number): Promise<SetCapacityResponse> {
  return requestJson('/api/capacity/set', 'post', { body: { resource, limit } });
}
