import type { components } from '@/lib/api.generated';
import { requestJson } from '../lib/http';

export type Whoami = components['schemas']['OperatorWhoamiResult'];

/** GET /api/operator/whoami: who the console's requests act as, and whether they may administer. */
export function getWhoami(): Promise<Whoami> {
  return requestJson('/api/operator/whoami', 'get');
}
