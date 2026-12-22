/** The registered projects the engine reads: where one's files are, its env, and what a key names. */
import type { RegisteredProject } from '../schemas/registered-project';

export interface IProjectStore {
  // Per-codebase env vars for workflow node injection
  getCodebaseEnvVars(codebaseId: string): Promise<Record<string, string>>;

  // Codebase lookup (for path resolution, through `ProjectStorageIdentity` in `@archon/paths`)
  getCodebase(id: string): Promise<{
    id: string;
    name: string;
    repository_url: string | null;
    default_cwd: string;
    kind: 'repo' | 'folder';
    storage_key: string | null;
  } | null>;

  /**
   * The registered project whose storage key is `projectKey` now, or null when none has it.
   * How a stored key (an item's, a hold's) becomes a name to show and an id to select.
   */
  getProjectByKey(projectKey: string): Promise<RegisteredProject | null>;
}
