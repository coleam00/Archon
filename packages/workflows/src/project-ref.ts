/**
 * How the engine names a project: its storage key, its codebase when it has one, and a name.
 * Attention items, notices and results all carry one.
 */
import { z } from 'zod';
import {
  isInsideArchonWorkspaces,
  projectKeyForStorageRoot,
  resolveRunStorageRoot,
  storageKeyToRecord,
  type ProjectStorageIdentity,
} from '@archon/paths/archon-paths';
import { stateProjectKeySchema } from './state-document-store';
import type { WorkflowRun } from './schemas/workflow-run';

/**
 * A project as the engine identifies it. `key` is the identity: the project storage key
 * state documents scope by, so `archon state --project <key>` reaches the same project.
 * `codebaseId` is null when the project has no codebase row, such as a run in an
 * unregistered directory (`@cwd/<basename>-<digest>`). `name` is the codebase's name, or otherwise
 * the key's last segment.
 */
export const projectRefSchema = z.object({
  key: stateProjectKeySchema,
  codebaseId: z.string().nullable(),
  name: z.string().min(1),
});
export type ProjectRef = z.infer<typeof projectRefSchema>;

/**
 * The project key of a storage root, or null when the root has none: it is outside the
 * workspaces directory, or does not name a project there.
 */
function projectKeyOf(root: string): string | null {
  if (!isInsideArchonWorkspaces(root)) return null;
  const key = stateProjectKeySchema.safeParse(projectKeyForStorageRoot(root));
  return key.success ? key.data : null;
}

/** The project a key names: the codebase's, or one with no codebase row, named by the key. */
export function projectRef(key: string, codebase: { id: string; name: string } | null): ProjectRef {
  const parsed = stateProjectKeySchema.parse(key);
  return {
    key: parsed,
    codebaseId: codebase?.id ?? null,
    name: codebase?.name ?? parsed.slice(parsed.lastIndexOf('/') + 1),
  };
}

/** The columns of a codebase row that name its project (`IProjectStore.getProjectIdentity`). */
export type StoredProjectIdentity = ProjectStorageIdentity & { id: string };

/**
 * The project a codebase row names; null without a row, or for a row with no key of its own
 * (`storageKeyToRecord`).
 */
export function projectRefForIdentity(codebase: StoredProjectIdentity | null): ProjectRef | null {
  const key = codebase === null ? null : storageKeyToRecord(codebase);
  return key === null ? null : projectRef(key, codebase);
}

/** The project a run belongs to, from its trusted storage root (`resolveRunStorageRoot`). */
export function projectRefForRun(
  run: Pick<WorkflowRun, 'output_root'>,
  codebase: StoredProjectIdentity | null
): ProjectRef | null {
  const root = resolveRunStorageRoot(run, codebase);
  const key = root === null ? null : projectKeyOf(root);
  return key === null ? null : projectRef(key, codebase);
}
