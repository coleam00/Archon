/**
 * The project operations: register a project, rename it, set its base branch, and remove it.
 * Each is the implementation of its declaration in `./operator-declarations` (name, CLI and
 * HTTP address) over the core functions that own it: `cloneRepository` and
 * `registerLocalProject`, `renameCodebase` (through deps), `setProjectBaseBranch`, and
 * `deleteProject`. The operator table (`./operator-operations`) holds them, and every surface
 * reaches them through it.
 */
import { isAbsolute } from 'node:path';
import { ConfiguredBaseBranchNotFoundError } from '@archon/git';
import { expandTilde } from '@archon/paths';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { z } from 'zod';
import { cloneRepository, ProjectRegistrationError, type CloneOptions } from '../handlers/clone';
import {
  ProjectKindDetectionError,
  registerLocalProject,
} from '../handlers/register-local-project';
import {
  CodebaseNameTakenError,
  CodebaseNotFoundError,
  CodebaseStorageIdentityChangeError,
} from '../db/codebases';
import type { Codebase } from '../schemas/codebase';
import { resolveProjectReference } from '../services/project-reference';
import type { IWorkflowHostStore } from '../workflows/host-store';
import {
  inputInvalidRefusalSchema,
  operationOver,
  refusalSet,
  type RefusedOutcome,
  type RefusalKind,
} from './operation';
import { operatorDeclarations } from './operator-declarations';
import { setProjectBaseBranch } from './project-base-branch';
import { notPermittedRefusalSchema } from './run-authorization';
import {
  projectAmbiguousRefusal,
  projectAmbiguousRefusalSchema,
  projectTargetRefusalKinds,
  targetProjectSchema,
  unknownProjectRefusal,
  unknownProjectRefusalSchema,
} from './run-target';
import {
  projectRemovalRefusalOf,
  type deleteProject,
  type ProjectRemovalRefusal,
} from './project-delete';

/** What the project operations read: the install's projects, and how one is renamed and removed. */
export interface ProjectOperationDeps {
  projects: {
    codebases: IWorkflowHostStore['codebases'];
    /** `renameCodebase`, or a refusal to run it where the store cannot (the file store). */
    renameProject: (id: string, name: string) => Promise<Codebase>;
    /** `deleteProject`, or a refusal to run it where the store cannot (the file store). */
    deleteProject: typeof deleteProject;
    /** The GitHub App a clone authenticates with, where the host has one (the server). */
    githubAppAuth?: CloneOptions['githubAppAuth'];
  };
}

/**
 * Each removal refusal `deleteProject` can end in, by kind: `conflict` while the project's
 * state refuses removal and a retry finishes it once that state is resolved (the project
 * changing during the removal is found after its worktrees were removed), `failed` when Git
 * refused a worktree or the managed clone stayed, and the operator must act; the refusal's
 * message says what was already removed.
 */
const REMOVAL_KINDS = {
  checkouts_held: 'conflict',
  clone_holds_other_checkouts: 'conflict',
  clone_path_unreadable: 'conflict',
  active_containers: 'conflict',
  active_worktrees: 'conflict',
  registration_changed: 'conflict',
  worktree_cleanup_failed: 'failed',
  workspace_retained: 'failed',
} as const satisfies Record<ProjectRemovalRefusal['kind'], RefusalKind>;

type RemovalCode = keyof typeof REMOVAL_KINDS;
const REMOVAL_CODES = Object.keys(REMOVAL_KINDS) as [RemovalCode, ...RemovalCode[]];

export const projectRefusalSchema = z.union([
  /** Only the operator or an admin may register, rename, change or remove a project. */
  notPermittedRefusalSchema,
  /** No registered project has this ID or name. */
  unknownProjectRefusalSchema,
  projectAmbiguousRefusalSchema,
  /** The path is in no git repository, and the request did not choose a folder project. */
  z.object({ code: z.literal('not_a_repository'), message: z.string() }),
  /** Registration refused: the URL or path, the checkout there, or the project holding it. */
  z.object({ code: z.literal('registration_refused'), message: z.string() }),
  /** Git could not say whether the path is a repository; nothing was registered. */
  z.object({ code: z.literal('kind_detection_failed'), message: z.string() }),
  /** Another project already has the name. */
  z.object({ code: z.literal('name_taken'), message: z.string() }),
  /** The new name would move the project's storage (worktrees, state, logs, artifacts). */
  z.object({ code: z.literal('storage_would_move'), message: z.string() }),
  /** A folder project has no base branch, or the name is not a valid branch name. */
  z.object({ code: z.literal('base_branch_invalid'), message: z.string() }),
  /** The project's reachable remote does not advertise the branch. */
  z.object({ code: z.literal('base_branch_not_found'), message: z.string() }),
  /** Removal refused, or removal done in part; `deleteProject`'s refusals, by their kind. */
  z.object({ code: z.enum(REMOVAL_CODES), message: z.string() }),
  inputInvalidRefusalSchema,
]);
export type ProjectRefusal = z.infer<typeof projectRefusalSchema>;

export const projectRefusals = refusalSet({
  name: 'ProjectRefusal',
  schema: projectRefusalSchema,
  kinds: {
    not_permitted: 'forbidden',
    ...projectTargetRefusalKinds,
    not_a_repository: 'invalid',
    registration_refused: 'invalid',
    kind_detection_failed: 'failed',
    name_taken: 'conflict',
    storage_would_move: 'conflict',
    base_branch_invalid: 'invalid',
    base_branch_not_found: 'invalid',
    ...REMOVAL_KINDS,
    input_invalid: 'invalid',
  },
  described: {
    forbidden: 'Only the operator or an admin may register, rename, change or remove a project',
    unknown: 'No registered project has this ID or name',
    invalid:
      'The request does not fit: the project name is shared by several projects, the path is in no git repository and folder was not set, registration refused the URL, path or checkout, or the base branch is refused',
    conflict:
      'The project is kept: another project has the new name, or the new name would move its storage; or, for a removal, a run, a waiting start, or open asks or waits hold its checkouts, or its managed clone holds another checkout, found before anything was removed; or its environments changed during the removal, found after its worktrees were removed. Retrying finishes the removal once that is resolved',
    failed:
      'The operator must act: Git could not say whether the path to register is a repository, and nothing was registered; or part of a removal was done, or could not be done, because Git refused to remove a worktree or the managed clone stayed after the registration was deleted. The refusal says what was already removed',
  },
});

const operation = operationOver<ProjectOperationDeps>();
const { refuse } = projectRefusals;

type Found =
  | { ok: true; project: Codebase }
  | RefusedOutcome<Extract<ProjectRefusal, { code: 'unknown_project' | 'project_ambiguous' }>>;

/** The registered project `selector` (ID or name) names, by the install-wide rule. */
async function findProject(
  codebases: ProjectOperationDeps['projects']['codebases'],
  selector: string
): Promise<Found> {
  const reference = resolveProjectReference(await codebases.listCodebaseClaims(), selector);
  if (reference.kind === 'ambiguous')
    return refuse(projectAmbiguousRefusal(selector, reference.candidates));
  const project =
    reference.kind === 'found' ? await codebases.getCodebase(reference.project.id) : null;
  if (project === null) return refuse(unknownProjectRefusal(selector, { byKey: false }));
  return { ok: true, project };
}

export const setBaseBranchInputSchema = z
  .strictObject({
    /** The project's ID or exact name. */
    project: z.string().min(1),
    /** The branch its worktrees start from. */
    baseBranch: z.string().min(1).optional(),
    /** Follow the remote's default branch instead of a pinned one. */
    clearBaseBranch: z.literal(true).optional(),
  })
  .refine(input => (input.baseBranch === undefined) !== (input.clearBaseBranch === undefined), {
    message: 'Give baseBranch or clearBaseBranch, not both',
  });

export const setBaseBranchResultSchema = z.object({
  project: targetProjectSchema,
  /** The stored base branch; null follows the remote's default branch. */
  baseBranch: z.string().nullable(),
});

/**
 * Pin a project's base branch, or clear it to follow the remote default, by the rule
 * registration applies (`setProjectBaseBranch`).
 */
const projectSet = operation(operatorDeclarations.projectSet, {
  input: setBaseBranchInputSchema,
  result: setBaseBranchResultSchema,
  refusals: {
    set: projectRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'base_branch_invalid', 'base_branch_not_found'],
  },
  run: async ({ projects }, input) => {
    const found = await findProject(projects.codebases, input.project);
    if (!found.ok) return found;
    const { project } = found;
    try {
      const updated = await setProjectBaseBranch(
        projects.codebases,
        project,
        input.baseBranch ?? null
      );
      return {
        ok: true,
        result: {
          project: { id: updated.id, name: updated.name },
          baseBranch: updated.default_branch,
        },
      };
    } catch (error) {
      if (error instanceof ProjectRegistrationError)
        return refuse({ code: 'base_branch_invalid', message: error.message });
      if (error instanceof ConfiguredBaseBranchNotFoundError)
        return refuse({ code: 'base_branch_not_found', message: error.message });
      throw error;
    }
  },
});

export const removeProjectInputSchema = z.strictObject({
  /** The project's ID or exact name. */
  project: z.string().min(1),
  /**
   * Remove even while runs, waiting starts, or open asks or waits hold its checkouts, and
   * remove the managed clone with any other checkout inside it. Containers, and a worktree
   * Git will not remove, still keep the project.
   */
  force: z.literal(true).optional(),
});

export const removeProjectResultSchema = z.object({ removed: targetProjectSchema });

/** Remove a project through `deleteProject`, the one owner of removal and its refusals. */
const projectRemove = operation(operatorDeclarations.projectRemove, {
  input: removeProjectInputSchema,
  result: removeProjectResultSchema,
  refusals: {
    set: projectRefusals,
    codes: ['unknown_project', 'project_ambiguous', ...REMOVAL_CODES],
  },
  run: async ({ projects }, input) => {
    const found = await findProject(projects.codebases, input.project);
    if (!found.ok) return found;
    const { project } = found;
    try {
      await projects.deleteProject(project, { force: input.force === true });
    } catch (error) {
      const refusal = projectRemovalRefusalOf(error);
      if (refusal === undefined) throw error;
      return { ok: false, refusal: { code: refusal.kind, message: refusal.message } };
    }
    return { ok: true, result: { removed: { id: project.id, name: project.name } } };
  },
});

export const addProjectInputSchema = z
  .strictObject({
    /** A repository URL to clone as a managed checkout. */
    url: z.string().min(1).optional(),
    /**
     * A local directory to register in place: absolute, or starting with `~`, which the host
     * registering it expands. A relative path would resolve against whichever process runs the
     * operation, so it is refused.
     */
    path: z
      .string()
      .min(1)
      .refine(path => isAbsolute(expandTilde(path)), {
        message: 'path must be absolute, or start with ~',
      })
      .optional(),
    /** Register `path`, with or without git, as a folder project that runs in place. */
    folder: z.literal(true).optional(),
    /** The branch its worktrees start from; omitted, it follows the remote's default branch. */
    baseBranch: z.string().trim().min(1).optional(),
    /** The project's name, for `path`; a clone is named after its owner and repository. */
    name: z.string().trim().min(1).max(255).optional(),
  })
  .refine(input => (input.url === undefined) !== (input.path === undefined), {
    message: 'Give exactly one of url (--url) or path (--path)',
  })
  .refine(input => input.url === undefined || (input.folder === undefined && !input.name), {
    message: 'folder (--folder) and name (--name) apply only to path (--path)',
  });

export const addProjectResultSchema = z.object({
  project: targetProjectSchema.extend({
    kind: z.enum(['repo', 'folder']),
    /** The value `--project` takes on the attention and state reads. */
    key: z.string(),
    /** Its checkout: the managed clone, or the registered directory. */
    path: z.string(),
  }),
  /** False when the URL or path was already registered and nothing changed. */
  registered: z.boolean(),
});

/**
 * Register a project: clone `url` (`cloneRepository`), or register `path` in place
 * (`registerLocalProject`, the one rule for a local path). A repeat changes nothing.
 */
const projectAdd = operation(operatorDeclarations.projectAdd, {
  input: addProjectInputSchema,
  result: addProjectResultSchema,
  refusals: {
    set: projectRefusals,
    codes: [
      'not_a_repository',
      'registration_refused',
      'kind_detection_failed',
      'base_branch_not_found',
    ],
  },
  run: async ({ projects }, input) => {
    const { codebases } = projects;
    let registered;
    try {
      if (input.url !== undefined)
        registered = await cloneRepository(codebases, input.url, {
          baseBranch: input.baseBranch,
          githubAppAuth: projects.githubAppAuth,
        });
      else {
        const local = await registerLocalProject(codebases, {
          path: input.path ?? '',
          folder: input.folder,
          name: input.name,
          baseBranch: input.baseBranch,
        });
        if (local.status === 'not_a_repository')
          return refuse({
            code: 'not_a_repository',
            message: `Not a git repository: ${local.path}. Set folder (--folder) to register it as a folder project.`,
          });
        registered = local.result;
      }
    } catch (error) {
      if (error instanceof ProjectRegistrationError)
        return refuse({ code: 'registration_refused', message: error.message });
      if (error instanceof ConfiguredBaseBranchNotFoundError)
        return refuse({ code: 'base_branch_not_found', message: error.message });
      if (error instanceof ProjectKindDetectionError)
        return refuse({ code: 'kind_detection_failed', message: error.message });
      throw error;
    }
    const row = await codebases.getCodebase(registered.codebaseId);
    if (row === null)
      throw new Error(`Registered project ${registered.codebaseId} could not be read back`);
    return {
      ok: true,
      result: {
        project: {
          id: row.id,
          name: row.name,
          kind: row.kind,
          key: projectKeyForCodebase(row, row.default_cwd),
          path: row.default_cwd,
        },
        registered: !registered.alreadyExisted,
      },
    };
  },
});

export const renameProjectInputSchema = z.strictObject({
  /** The project's ID or exact name. */
  project: z.string().min(1),
  /** Its new name. */
  name: z.string().trim().min(1).max(255),
});

export const renameProjectResultSchema = z.object({ project: targetProjectSchema });

/** Rename a project through `renameCodebase`, which refuses a taken name or a storage move. */
const projectRename = operation(operatorDeclarations.projectRename, {
  input: renameProjectInputSchema,
  result: renameProjectResultSchema,
  refusals: {
    set: projectRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'name_taken', 'storage_would_move'],
  },
  run: async ({ projects }, input) => {
    const found = await findProject(projects.codebases, input.project);
    if (!found.ok) return found;
    try {
      const renamed = await projects.renameProject(found.project.id, input.name);
      return { ok: true, result: { project: { id: renamed.id, name: renamed.name } } };
    } catch (error) {
      if (error instanceof CodebaseNameTakenError)
        return refuse({ code: 'name_taken', message: error.message });
      if (error instanceof CodebaseStorageIdentityChangeError)
        return refuse({ code: 'storage_would_move', message: error.message });
      // Removed after it was found.
      if (error instanceof CodebaseNotFoundError)
        return refuse(unknownProjectRefusal(input.project, { byKey: false }));
      throw error;
    }
  },
});

/** The project operations, keyed by their declared names. */
export const projectOperationEntries = {
  projectAdd,
  projectRename,
  projectSet,
  projectRemove,
} as const;
