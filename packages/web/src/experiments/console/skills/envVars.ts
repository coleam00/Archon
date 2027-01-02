import type { components } from '../../../lib/api.generated';
import { requestJson } from '../lib/http';

/**
 * Per-project environment variables.
 *
 * The server intentionally never returns values — only names — so the UI can
 * never accidentally surface a secret. To rotate a key the user sets a new
 * value via `setEnvVar`; the existing value is overwritten server-side.
 */

export async function listEnvVarKeys(projectId: string): Promise<string[]> {
  const res = await requestJson('/api/project-env/list', 'get', { query: { project: projectId } });
  return res.names;
}

export async function setEnvVar(projectId: string, key: string, value: string): Promise<void> {
  await requestJson('/api/project-env/set', 'post', {
    body: {
      project: projectId,
      name: key,
      value,
    } satisfies components['schemas']['ProjectEnvSetInput'],
  });
}

export async function deleteEnvVar(projectId: string, key: string): Promise<void> {
  await requestJson('/api/project-env/unset', 'post', {
    body: {
      project: projectId,
      name: key,
    } satisfies components['schemas']['ProjectEnvUnsetInput'],
  });
}
