/** The registered projects the engine reads: where one's files are, its env, and what a key names. */
import type { StoredProjectIdentity } from '../project-ref';
import type { RegisteredProject } from '../schemas/registered-project';

export interface IProjectStore {
  // Per-codebase env vars for workflow node injection
  getCodebaseEnvVars(codebaseId: string): Promise<Record<string, string>>;

  /**
   * A codebase whose checkout the caller uses. Throws, with the repair, when its stored path
   * cannot be used; a caller that only names the project reads `getProjectIdentity`.
   */
  getCodebase(id: string): Promise<{
    id: string;
    name: string;
    repository_url: string | null;
    default_cwd: string;
    kind: 'repo' | 'folder';
    storage_key: string | null;
  } | null>;

  /**
   * What names a registered project, as its row stores it, or null when no row has the id. An
   * unusable stored path does not fail it, so one such project never stops a list that names
   * every project. Its `default_cwd` is no checkout to use: that is `getCodebase`'s to give.
   */
  getProjectIdentity(id: string): Promise<StoredProjectIdentity | null>;

  /**
   * The registered project whose storage key is `projectKey` now, or null when none has it.
   * How a stored key (an item's, a hold's) becomes a name to show and an id to select.
   */
  getProjectByKey(projectKey: string): Promise<RegisteredProject | null>;
}
