import { useState } from 'react';
import { reload, useEntity, type EntityView } from '../store/cache';
import { K } from '../store/keys';
import * as skill from '../skills';
import type { ProjectForge } from '../skills/forge';

export type ForgeProject = Extract<ProjectForge, { kind: 'forge' }>;
export type ForgeOverview = Extract<ForgeProject['overview'], { status: 'ok' }>['value'];
export type ForgeItem = NonNullable<ForgeOverview['issues']>[number];

/**
 * A project's forge, shared by the tab, the header link, the rail counts and the forge
 * page through one cache key, so a project page costs one request.
 */
export function useProjectForge(projectId: string): EntityView<ProjectForge> {
  return useEntity<ProjectForge>(
    K.projectForge(projectId),
    () => skill.getProjectForge(projectId),
    { revalidateOnSubscribe: true }
  );
}

/**
 * Reads the project's forge again, past the server's cache, into the key every reader of
 * `useProjectForge` shares. What is on screen stays until the answer lands; a request that
 * fails leaves it there with the key's `error` set. While one runs, `refresh` does nothing,
 * so its button can be `aria-disabled` rather than `disabled`, which would drop keyboard focus.
 */
export function useForgeRefresh(projectId: string): { refreshing: boolean; refresh: () => void } {
  const [refreshing, setRefreshing] = useState(false);
  return {
    refreshing,
    refresh: (): void => {
      if (refreshing) return;
      setRefreshing(true);
      void reload(K.projectForge(projectId), () =>
        skill.getProjectForge(projectId, { refresh: true })
      ).finally(() => {
        setRefreshing(false);
      });
    },
  };
}

/** The overview when the project has a forge and its read succeeded. */
export function forgeOverview(forge: ProjectForge | undefined): ForgeOverview | undefined {
  return forge?.kind === 'forge' && forge.overview.status === 'ok'
    ? forge.overview.value
    : undefined;
}
