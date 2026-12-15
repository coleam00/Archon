/**
 * The project operations: set a registered project's base branch, and remove a project. Each
 * is the implementation of its declaration in `./operator-declarations` (name, CLI and HTTP
 * address) over the one core function that owns it: `setProjectBaseBranch` and
 * `deleteProject`. The operator table (`./operator-operations`) holds them, and every surface
 * reaches them through it.
 */
import { ConfiguredBaseBranchNotFoundError } from '@archon/git';
import { z } from 'zod';
import { ProjectRegistrationError } from '../handlers/clone';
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
  unknownProjectRefusalSchema,
} from './run-target';
import {
  projectRemovalRefusalOf,
  type deleteProject,
  type ProjectRemovalRefusal,
} from './project-delete';

/** What the project operations read: the install's projects, and how one is removed. */
export interface ProjectOperationDeps {
  projects: {
    codebases: Pick<
      IWorkflowHostStore['codebases'],
      'listCodebaseClaims' | 'getCodebase' | 'updateCodebase'
    >;
    /** `deleteProject`, or a refusal to run it where the store cannot (the file store). */
    deleteProject: typeof deleteProject;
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
  /** Only the operator or an admin may change or remove a project. */
  notPermittedRefusalSchema,
  /** No registered project has this ID or name. */
  unknownProjectRefusalSchema,
  projectAmbiguousRefusalSchema,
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
    base_branch_invalid: 'invalid',
    base_branch_not_found: 'invalid',
    ...REMOVAL_KINDS,
    input_invalid: 'invalid',
  },
  described: {
    forbidden: 'Only the operator or an admin may change or remove a project',
    unknown: 'No registered project has this ID or name',
    invalid:
      'The request does not fit: the project name is shared by several projects, or the base branch is refused',
    conflict:
      'The project is kept: a run, a waiting start, or open asks or waits hold its checkouts, or its managed clone holds another checkout, found before anything was removed; or its environments changed during the removal, found after its worktrees were removed. Retrying finishes the removal once that is resolved',
    failed:
      'Part of the removal was done, or could not be done, and the operator must act: Git refused to remove a worktree, or the managed clone stayed after the registration was deleted. The refusal says what was already removed',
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
  if (project === null)
    return refuse({
      code: 'unknown_project',
      message: `No project is registered as '${selector}' (on the CLI: \`archon project list\` shows them).`,
    });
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

/** The project operations, keyed by their declared names. */
export const projectOperationEntries = { projectSet, projectRemove } as const;
