/**
 * The project operations: list the registered projects, register a project, rename it, move it
 * to another path, set its base branch, and remove it. Each is the implementation of its
 * declaration in `./operator-declarations` (name, CLI and HTTP address) over the core functions
 * that own it:
 * `cloneRepository` and `registerLocalProject`, `renameCodebase` (through deps),
 * `decideLocalProject` and `moveCodebase` (through deps), `setProjectBaseBranch`, and
 * `deleteProject`. The operator table (`./operator-operations`) holds them, and every surface
 * reaches them through it.
 */
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { ConfiguredBaseBranchNotFoundError, toRepoPath } from '@archon/git';
import { expandTilde } from '@archon/paths';
import { projectKeyForCodebase, storageKeyToRecord } from '@archon/paths/archon-paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { z } from 'zod';
import { cloneRepository, ProjectRegistrationError, type CloneOptions } from '../handlers/clone';
import {
  decideLocalProject,
  ProjectKindDetectionError,
  registerLocalProject,
} from '../handlers/register-local-project';
import {
  CodebaseNameTakenError,
  CodebaseNotFoundError,
  CodebaseStorageIdentityChangeError,
  type MovedCodebase,
  type RenamedCodebase,
} from '../db/codebases';
import { ProjectFollowRefusedError, ProjectRemoteHeldError } from '../services/project-follow';
import { uncheckedBaseBranchSchema, type Codebase } from '../schemas/codebase';
import { listProjects } from '../services/project-list';
import {
  projectWorktreePaths,
  reconnectProjectWorktrees,
  unlinkedWorktreeSchema,
} from '../services/worktree-link';
import { storedCheckoutProblemSchema } from '../utils/codebase-path';
import { shellWord } from '@archon/paths/shell-word';
import type { IWorkflowHostStore } from '../workflows/host-store';
import {
  inputInvalidRefusalSchema,
  operationOver,
  refusalSet,
  type DeclaredRefusal,
} from './operation';
import { operatorDeclarations } from './operator-declarations';
import { setProjectBaseBranch } from './project-base-branch';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusals,
  resolveProjectClaim,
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
    renameProject: (id: string, name: string, repository?: string) => Promise<RenamedCodebase>;
    /** `moveCodebase`, or a refusal to run it where the store cannot (the file store). */
    moveProject: (id: string, path: string) => Promise<MovedCodebase>;
    /** The worktrees Archon records for a project: a move reconnects them to its new checkout. */
    isolation: Pick<IWorkflowHostStore['isolation'], 'listByCodebase'>;
    /** `deleteProject`, or a refusal to run it where the store cannot (the file store). */
    deleteProject: typeof deleteProject;
    /** The GitHub App a clone authenticates with, where the host has one: the server, and `archon chat`. */
    githubAppAuth?: CloneOptions['githubAppAuth'];
  };
}

/** What each refusal `deleteProject` can end in declares. A kind it adds does not compile without one. */
const removalRefusals = {
  checkouts_held: {
    kind: 'conflict',
    meaning:
      "A run, a waiting start, or an open ask or wait holds one of the project's checkouts, or a run of the project has not ended. Nothing was removed. Wait for that work or release it, or use force.",
  },
  clone_holds_other_checkouts: {
    kind: 'conflict',
    meaning:
      "The project's managed clone holds another project's checkout. Nothing was removed. Remove that one first, or use force to remove the clone with it.",
  },
  clone_path_unreadable: {
    kind: 'conflict',
    meaning:
      "A path could not be read, so whether it lies inside the project's managed clone is not known. Nothing was removed. Make the path readable, or remove its registration.",
  },
  active_containers: {
    kind: 'conflict',
    meaning:
      'Container environments of the project remain, so the project is kept. Clean them up, then remove the project again. Worktrees already removed stay removed.',
  },
  active_worktrees: {
    kind: 'conflict',
    meaning:
      'A worktree of the project was still active when its registration was to be deleted, so the project is kept. Remove it again. Worktrees already removed stay removed.',
  },
  registration_changed: {
    kind: 'conflict',
    meaning:
      'The registration of a worktree changed, or another process is removing it, so the project is kept. Remove it again once that has settled. Worktrees already removed stay removed.',
  },
  worktree_cleanup_failed: {
    kind: 'failed',
    meaning:
      "A worktree could not be removed, so the project and that worktree's record are kept. The message gives the cause, names any worktree already removed, and says when part of this one may be gone and where the rest is. Resolve the cause, then remove the project again.",
  },
  workspace_retained: {
    kind: 'failed',
    meaning:
      "The project's registration is deleted, but its managed clone, or the link to its checkout, could not be removed from disk. Remove what the message names by hand; of a link, only the link.",
  },
} as const satisfies Record<ProjectRemovalRefusal['kind'], DeclaredRefusal>;

type RemovalCode = keyof typeof removalRefusals;
const REMOVAL_CODES = Object.keys(removalRefusals) as [RemovalCode, ...RemovalCode[]];

export const projectRefusalSchema = z.union([
  notPermittedRefusalSchema,
  unknownProjectRefusalSchema,
  projectAmbiguousRefusalSchema,
  z.object({ code: z.literal('not_a_repository'), message: z.string() }),
  z.object({ code: z.literal('path_missing'), message: z.string() }),
  z.object({ code: z.literal('path_held'), message: z.string() }),
  z.object({ code: z.literal('registration_refused'), message: z.string() }),
  z.object({ code: z.literal('kind_detection_failed'), message: z.string() }),
  z.object({ code: z.literal('name_taken'), message: z.string() }),
  z.object({ code: z.literal('remote_held'), message: z.string() }),
  z.object({ code: z.literal('follow_refused'), message: z.string() }),
  z.object({ code: z.literal('storage_would_move'), message: z.string() }),
  z.object({ code: z.literal('base_branch_invalid'), message: z.string() }),
  z.object({ code: z.literal('base_branch_not_found'), message: z.string() }),
  z.object({ code: z.enum(REMOVAL_CODES), message: z.string() }),
  inputInvalidRefusalSchema,
]);
export type ProjectRefusal = z.infer<typeof projectRefusalSchema>;

export const projectRefusals = refusalSet({
  name: 'ProjectRefusal',
  schema: projectRefusalSchema,
  byCode: {
    ...notPermittedRefusals,
    ...projectTargetRefusals,
    not_a_repository: {
      kind: 'invalid',
      meaning:
        'The path is in no git repository. Set folder to add it as a folder project; a repository project moves only to a checkout.',
    },
    path_missing: {
      kind: 'invalid',
      meaning: 'The path to move the project to does not exist.',
    },
    path_held: {
      kind: 'conflict',
      meaning:
        'Another project already holds the checkout at this path, so the project was not moved.',
    },
    registration_refused: {
      kind: 'invalid',
      meaning:
        'The URL or path given cannot be registered, or moved to, as asked. The message says why.',
    },
    kind_detection_failed: {
      kind: 'failed',
      meaning:
        "Git could not say whether the path is a repository, so nothing was changed. The message gives Git's error.",
    },
    name_taken: {
      kind: 'conflict',
      meaning: 'Another project already has this name.',
    },
    remote_held: {
      kind: 'conflict',
      meaning:
        "Another project already holds the repository given, or the one the checkout's remote names, so nothing was changed.",
    },
    follow_refused: {
      kind: 'invalid',
      meaning:
        'The project cannot follow the repository given. Nothing was changed; the message says why.',
    },
    storage_would_move: {
      kind: 'conflict',
      meaning:
        "The new path would change where the project's worktrees or storage are, so the project was not moved.",
    },
    base_branch_invalid: {
      kind: 'invalid',
      meaning:
        'The base branch cannot be set on this project, for example because it is a folder project or the name is not valid. The message says why.',
    },
    base_branch_not_found: {
      kind: 'invalid',
      meaning:
        "The project's remote has no branch of this name or, with no remote, the repository has none. The message says how to choose another.",
    },
    ...removalRefusals,
  },
});

const operation = operationOver<ProjectOperationDeps>();
const { refuse } = projectRefusals;

/** The registered project `selector` (id, name or key) names, its stored path validated. */
async function findProject(
  codebases: ProjectOperationDeps['projects']['codebases'],
  selector: string
): ReturnType<typeof resolveProjectClaim> {
  const found = await resolveProjectClaim(codebases, selector);
  if (!found.ok) return found;
  const project = await codebases.getCodebase(found.project.id);
  if (project === null) return refuse(unknownProjectRefusal(selector));
  return { ok: true, project };
}

/**
 * Registration's refusals of a local path, as the operator reads them, for an add and a move:
 * the path, checkout or holder refused, or Git could not say whether it is a repository.
 */
function registrationRefusal(error: unknown) {
  if (error instanceof ProjectRegistrationError)
    return refuse({ code: 'registration_refused', message: error.message });
  if (error instanceof ProjectKindDetectionError)
    return refuse({ code: 'kind_detection_failed', message: error.message });
  return undefined;
}

/** What `moveCodebase` refuses to write, as the operator reads it. */
function moveRefusal(error: unknown) {
  if (error instanceof CodebaseStorageIdentityChangeError)
    return refuse({ code: 'storage_would_move', message: error.message });
  if (error instanceof ProjectRemoteHeldError)
    return refuse({ code: 'remote_held', message: error.message });
  return undefined;
}

/** Present only when the base branch was stored without a check: why, and how to get it checked. */
const baseBranchUnchecked = { baseBranchUnchecked: uncheckedBaseBranchSchema.optional() };

/** The project's id, name or key. */
const namedProject = { project: z.string().min(1) };

export const setBaseBranchInputSchema = z.union(
  [
    /** The branch its worktrees start from. */
    z.strictObject({ ...namedProject, baseBranch: z.string().min(1) }),
    /** Follow the remote's default branch instead of a pinned one. */
    z.strictObject({ ...namedProject, clearBaseBranch: z.literal(true) }),
  ],
  {
    error: 'Name a branch with baseBranch, or clear it with clearBaseBranch: true: one of the two.',
  }
);

export const setBaseBranchResultSchema = z.object({
  project: targetProjectSchema,
  /** The stored base branch; null follows the remote's default branch. */
  baseBranch: z.string().nullable(),
  ...baseBranchUnchecked,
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
      const { codebase: updated, unchecked } = await setProjectBaseBranch(
        projects.codebases,
        project,
        'baseBranch' in input ? input.baseBranch : null
      );
      return {
        ok: true,
        result: {
          project: { id: updated.id, name: updated.name },
          baseBranch: updated.default_branch,
          ...(unchecked ? { baseBranchUnchecked: unchecked } : {}),
        },
      };
    } catch (error) {
      if (error instanceof ProjectRegistrationError)
        return refuse({ code: 'base_branch_invalid', message: error.message });
      if (error instanceof ConfiguredBaseBranchNotFoundError) {
        const set = `archon ${operatorDeclarations.projectSet.cli.command.join(' ')} --project ${shellWord(input.project)}`;
        const fix =
          error.remote === null
            ? "Set a branch the repository has with baseBranch, or use the branch checked out in the project's checkout with clearBaseBranch"
            : "Set a branch the remote has with baseBranch, or follow the remote's default branch with clearBaseBranch";
        return refuse({
          code: 'base_branch_not_found',
          message: `${error.message} ${fix} (on the CLI: \`${set} --base-branch <branch>\` or \`${set} --clear-base-branch\`).`,
        });
      }
      throw error;
    }
  },
});

export const removeProjectInputSchema = z.strictObject({
  /** The project's id, name or key. */
  project: z.string().min(1),
  /**
   * Remove even while runs, waiting starts, or open asks or waits hold its checkouts, and
   * remove the managed clone with any other checkout inside it. Containers, and a worktree
   * Git will not remove, still keep the project.
   */
  force: z.literal(true).optional(),
});

export const removeProjectResultSchema = z.object({
  removed: targetProjectSchema,
  /** The project's checkout, when it stays on disk because it is not at its managed `source/`. */
  keptCheckout: z.string().optional(),
  /** The project's storage folder, where its logs, artifacts and state stay. */
  keptStorage: z.string().optional(),
  /** Worktree folders left on disk because the project's own folder is gone. */
  keptWorktrees: z.object({ reason: z.string(), paths: z.array(z.string()) }).optional(),
});

/** Remove a project through `deleteProject`, the one owner of removal and its refusals. */
const projectRemove = operation(operatorDeclarations.projectRemove, {
  input: removeProjectInputSchema,
  result: removeProjectResultSchema,
  refusals: {
    set: projectRefusals,
    codes: ['unknown_project', 'project_ambiguous', ...REMOVAL_CODES],
  },
  run: async ({ projects }, input) => {
    const found = await resolveProjectClaim(projects.codebases, input.project);
    if (!found.ok) return found;
    const { project } = found;
    try {
      const kept = await projects.deleteProject(project, { force: input.force === true });
      return {
        ok: true,
        result: { removed: { id: project.id, name: project.name }, ...kept },
      };
    } catch (error) {
      const refusal = projectRemovalRefusalOf(error);
      if (refusal === undefined) throw error;
      return { ok: false, refusal: { code: refusal.kind, message: refusal.message } };
    }
  },
});

/**
 * A local directory: absolute, or starting with `~`, which the host expands. A relative path
 * would resolve against whichever process runs the operation, so it is refused.
 */
const localPathSchema = z
  .string()
  .min(1)
  .refine(path => isAbsolute(expandTilde(path)), {
    message: 'path must be absolute, or start with ~',
  });

/** The branch its worktrees start from; omitted, it follows the remote's default branch. */
const addedBaseBranch = { baseBranch: z.string().trim().min(1).optional() };

/** A local directory to register in place. */
export const addLocalProjectInputSchema = z.strictObject({
  path: localPathSchema,
  /** Register `path`, with or without git, as a folder project that runs in place. */
  folder: z.literal(true).optional(),
  ...addedBaseBranch,
  /** The project's name; a clone is named after its owner and repository. */
  name: z.string().trim().min(1).max(255).optional(),
});

export const addProjectInputSchema = z.union(
  [
    /** A repository URL to clone as a managed checkout. */
    z.strictObject({ url: z.string().min(1), ...addedBaseBranch }),
    addLocalProjectInputSchema,
  ],
  {
    error:
      'Name a repository to clone with url, or a local directory with path: one of the two. folder and name go with path.',
  }
);

/** One registered project as an operator reads it, the row `projectList` and `projectAdd` return. */
export const projectRowSchema = targetProjectSchema.extend({
  kind: z.enum(['repo', 'folder']),
  /** The project key, which a rename keeps. Every operation that names a project takes it beside the id and name. */
  key: z.string(),
  /** Its checkout: the managed clone, or the registered directory. */
  path: z.string(),
  /** The branch its worktrees start from, as `projectSet` pins it; null follows the remote's default. */
  baseBranch: z.string().nullable(),
});

/** A codebase as its project row. The repository URL stays out: naming a project never needs it. */
function projectRow(codebase: Codebase): z.infer<typeof projectRowSchema> {
  return {
    id: codebase.id,
    name: codebase.name,
    kind: codebase.kind,
    key: projectKeyForCodebase(codebase, codebase.default_cwd),
    path: codebase.default_cwd,
    baseBranch: codebase.default_branch,
  };
}

/** A listed project: its row, with what `listProjects` found about its remote and its checkout. */
const projectListRowSchema = projectRowSchema.extend({
  /** Null for a project with no key of its own (a stored path such as `.`); its `projectMove` records one. */
  key: projectRowSchema.shape.key.nullable(),
  /** Present only when the row's checkout cannot be used: what is wrong, and the `projectMove` that repairs it. */
  problem: storedCheckoutProblemSchema.optional(),
  /** Present only when another project stands for this one's remote: that project. */
  duplicateOf: targetProjectSchema.optional(),
});

/**
 * Every registered project, as `listProjects` answers; anyone may read them, as anyone reads
 * the holds and attention naming them.
 */
const projectList = operation(operatorDeclarations.projectList, {
  input: z.strictObject({}),
  result: z.object({ projects: z.array(projectListRowSchema) }),
  refusals: { set: projectRefusals, codes: [] },
  run: async ({ projects }) => ({
    ok: true,
    result: {
      projects: (await listProjects(projects.codebases)).map(({ codebase, ...found }) => ({
        ...projectRow(codebase),
        key: storageKeyToRecord(codebase),
        // Absent facts carry no key, so a clean row reads exactly as `projectAdd` returns it.
        ...found,
      })),
    },
  }),
});

export const addProjectResultSchema = z.object({
  project: projectRowSchema,
  /** False when the URL or path was already registered and nothing changed. */
  registered: z.boolean(),
  ...baseBranchUnchecked,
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
      if ('url' in input)
        registered = await cloneRepository(codebases, input.url, {
          baseBranch: input.baseBranch,
          githubAppAuth: projects.githubAppAuth,
        });
      else {
        const local = await registerLocalProject(codebases, {
          path: input.path,
          folder: input.folder,
          name: input.name,
          baseBranch: input.baseBranch,
        });
        if (local.status === 'not_a_repository')
          return refuse({
            code: 'not_a_repository',
            message: `Not a git repository: ${local.path}. Set folder to register it as a folder project.`,
          });
        registered = local.result;
      }
    } catch (error) {
      if (error instanceof ConfiguredBaseBranchNotFoundError) {
        const fix =
          error.remote === null
            ? 'Give a branch the repository has as baseBranch, or leave it out to use the checked-out branch'
            : "Give a branch the remote has as baseBranch, or leave it out to follow the remote's default branch";
        return refuse({
          code: 'base_branch_not_found',
          message: `${error.message} ${fix} (on the CLI: the \`--base-branch\` flag of \`archon ${operatorDeclarations.projectAdd.cli.command.join(' ')}\`).`,
        });
      }
      const refused = registrationRefusal(error);
      if (refused) return refused;
      throw error;
    }
    const { baseBranchUnchecked: unchecked } = registered;
    const row = await codebases.getCodebase(registered.codebaseId);
    if (row === null)
      throw new Error(`Registered project ${registered.codebaseId} could not be read back`);
    return {
      ok: true,
      result: {
        project: projectRow(row),
        registered: !registered.alreadyExisted,
        ...(unchecked ? { baseBranchUnchecked: unchecked } : {}),
      },
    };
  },
});

export const renameProjectInputSchema = z.strictObject({
  /** The project's id, name or key. */
  project: z.string().min(1),
  /** Its new name. */
  name: z.string().trim().min(1).max(255),
  /**
   * The path its repository has now on the same forge host (`owner/repo`), after the forge
   * renamed or transferred it. Changes the recorded remote, and the URLs of the git remotes in
   * the project's checkout that point at it.
   */
  repository: z.string().trim().min(1).optional(),
});

export const renameProjectResultSchema = z.object({
  project: targetProjectSchema,
  /** The repository the project follows now, when one was given. */
  repository: z.string().optional(),
  /** The git remotes changed in the project's checkout, when a repository was given. */
  remotes: z.array(z.string()).optional(),
});

/**
 * Rename a project through `renameCodebase`, which refuses a taken name, and with `repository`
 * follow a repository its forge renamed or transferred. The project keeps its key, storage and
 * history.
 */
const projectRename = operation(operatorDeclarations.projectRename, {
  input: renameProjectInputSchema,
  result: renameProjectResultSchema,
  refusals: {
    set: projectRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'name_taken', 'remote_held', 'follow_refused'],
  },
  run: async ({ projects }, input) => {
    const found = await findProject(projects.codebases, input.project);
    if (!found.ok) return found;
    try {
      const { repository } = input;
      const renamed = await projects.renameProject(found.project.id, input.name, repository);
      return {
        ok: true,
        result: {
          project: { id: renamed.project.id, name: renamed.project.name },
          ...(repository === undefined ? {} : { repository, remotes: renamed.remotes }),
        },
      };
    } catch (error) {
      if (error instanceof CodebaseNameTakenError)
        return refuse({ code: 'name_taken', message: error.message });
      if (error instanceof ProjectRemoteHeldError)
        return refuse({ code: 'remote_held', message: error.message });
      if (error instanceof ProjectFollowRefusedError)
        return refuse({ code: 'follow_refused', message: error.message });
      // Removed after it was found.
      if (error instanceof CodebaseNotFoundError)
        return refuse(unknownProjectRefusal(input.project));
      throw error;
    }
  },
});

export const moveProjectInputSchema = z.strictObject({
  /** The project's id, name or key. */
  project: z.string().min(1),
  /** The directory to move it to; a path in a git repository moves a repository project to its root. */
  path: localPathSchema,
});

export const moveProjectResultSchema = z.object({
  project: targetProjectSchema.extend({
    /** Its checkout after the move. */
    path: z.string(),
  }),
  /** The path it was registered at, as stored (an older version may have stored it relative). */
  previousPath: z.string(),
  /** False when it already was registered at the path. Its worktrees are reconnected either way. */
  moved: z.boolean(),
  /**
   * The recorded remote before and after, without credentials. Present only when it changed: the
   * checkout's remote was the recorded one without its SSH port.
   */
  remote: z.object({ from: z.string(), to: z.string() }).optional(),
  /** The worktrees whose repository was gone, and that now belong to this checkout. */
  reconnectedWorktrees: z.array(z.string()).optional(),
  /** The worktrees that do not belong to this checkout and were left as they are, with what to do. */
  unlinkedWorktrees: z.array(unlinkedWorktreeSchema).optional(),
});

/**
 * Move a project to another checkout path, keeping its kind. Where the path lands, and which
 * project already holds it, is registration's decision (`decideLocalProject`), so a move never
 * puts a second project on a checkout; the write (`moveCodebase`) keeps its storage and refuses
 * a move of its worktrees. It also repairs a row an older version stored with a relative path,
 * and, also when the path stays, records a checkout's remote that lost its SSH port.
 *
 * Git keeps the checkout's path in each linked worktree, so the move ends by reconnecting those
 * whose repository is gone (`reconnectProjectWorktrees`), also when the project already is at the
 * path: a project that an older version moved is mended by the same move. Links change only after
 * the registration, so a refused move changes none, and one that stays broken is in the result.
 */
const projectMove = operation(operatorDeclarations.projectMove, {
  input: moveProjectInputSchema,
  result: moveProjectResultSchema,
  refusals: {
    set: projectRefusals,
    codes: [
      'unknown_project',
      'project_ambiguous',
      'path_missing',
      'path_held',
      'remote_held',
      'not_a_repository',
      'registration_refused',
      'kind_detection_failed',
      'storage_would_move',
    ],
  },
  run: async ({ projects }, input) => {
    const found = await resolveProjectClaim(projects.codebases, input.project);
    if (!found.ok) return found;
    const { project } = found;
    const canonical = await canonicalPath(input.path);
    if (!existsSync(canonical))
      return refuse({
        code: 'path_missing',
        message: `Path does not exist: ${canonical}. "${project.name}" was not moved.`,
      });
    try {
      const decision = await decideLocalProject(projects.codebases, canonical, {
        folder: project.kind === 'folder',
        mode: 'write',
      });
      if (decision.kind === 'not_a_repository')
        return refuse({
          code: 'not_a_repository',
          message: `Not a git repository: ${decision.path}. "${project.name}" is a repository project, so it moves only to a checkout; nothing was changed.`,
        });
      if (decision.kind === 'held' && decision.codebase.id !== project.id)
        return refuse({
          code: 'path_held',
          message:
            `Project "${decision.codebase.name}" already holds ${decision.codebase.default_cwd}, so "${project.name}" was not moved there. ` +
            `Remove one of the two projects, or move "${project.name}" to a path no project holds.`,
        });
      // The decision was made for the project's own kind, so the destination keeps it.
      const path = decision.kind === 'held' ? decision.path : decision.target.path;
      const worktrees =
        project.kind === 'folder'
          ? []
          : await projectWorktreePaths(projects.isolation, project.id, toRepoPath(path));
      const recorded = await projects.moveProject(project.id, path);
      return {
        ok: true,
        result: {
          project: { id: project.id, name: project.name, path },
          previousPath: project.default_cwd,
          moved: path !== project.default_cwd,
          ...recorded,
          ...(await reconnectProjectWorktrees(worktrees, { id: project.id, default_cwd: path })),
        },
      };
    } catch (error) {
      const refused = moveRefusal(error) ?? registrationRefusal(error);
      if (refused) return refused;
      // Removed after it was found.
      if (error instanceof CodebaseNotFoundError)
        return refuse(unknownProjectRefusal(input.project));
      throw error;
    }
  },
});

/** The project operations, keyed by their declared names. */
export const projectOperationEntries = {
  projectList,
  projectAdd,
  projectRename,
  projectMove,
  projectSet,
  projectRemove,
} as const;
