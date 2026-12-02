import { requestJson } from '../lib/http';
import type { components } from '@/lib/api.generated';

export type ProjectForge = components['schemas']['ProjectForge'];

/**
 * A project's repository on its forge: no forge, an unresolved one, or its overview.
 * `refresh` has the server read the forge again instead of answering from its last read.
 */
export async function getProjectForge(
  projectId: string,
  { refresh = false }: { refresh?: boolean } = {}
): Promise<ProjectForge> {
  return requestJson('/api/codebases/{id}/forge', 'get', {
    params: { id: projectId },
    query: refresh ? { refresh: 'true' } : {},
  });
}
