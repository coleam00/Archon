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
import {
  ambiguousProjectNameMessage,
  resolveProjectReference,
} from '../services/project-reference';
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
import { authorizeRunAction, UserLookupFailedError, type RunActor } from './run-authorization';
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
    /** Who asks: their role decides whether they may change projects. */
    users: Pick<IWorkflowHostStore['users'], 'getUserById'>;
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

const projectSchema = z.object({ id: z.string(), name: z.string() });

export const projectRefusalSchema = z.union([
  /** Only the operator or an admin may change or remove a project. */
  z.object({ code: z.literal('not_permitted'), message: z.string() }),
  /** No registered project has this ID or name. */
  z.object({ code: z.literal('unknown_project'), message: z.string() }),
  /** Several projects share this name; `candidates` are they, to pick one by ID. */
  z.object({
    code: z.literal('ambiguous_project'),
    message: z.string(),
    candidates: z.array(projectSchema),
  }),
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
    unknown_project: 'unknown',
    ambiguous_project: 'invalid',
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

/**
 * Whether `actor` may change or remove a project. A project has no starter, so the run rule
 * given none leaves the operator and an admin. Not knowing who asks is a failure to report,
 * never a refusal. The chat command that removes a project asks this too.
 */
export async function mayChangeProjects(
  users: ProjectOperationDeps['projects']['users'],
  actor: RunActor
): Promise<boolean> {
  if (actor.kind === 'unresolved') throw new UserLookupFailedError(actor.error);
  const role = actor.kind === 'user' ? (await users.getUserById(actor.userId))?.role : undefined;
  return authorizeRunAction(actor, null, role);
}

export const PROJECT_CHANGE_FORBIDDEN =
  'Only the operator or an admin can change or remove a project. An operator can grant admin with `archon user role <user-id> admin`.';

type Found =
  | { ok: true; project: Codebase }
  | RefusedOutcome<
      Extract<ProjectRefusal, { code: 'not_permitted' | 'unknown_project' | 'ambiguous_project' }>
    >;

/**
 * The registered project `selector` (ID or name) names, by the install-wide rule, once
 * `actor` is known to be allowed to change it: nothing is read before that.
 */
async function findProject(
  { codebases, users }: ProjectOperationDeps['projects'],
  selector: string,
  actor: RunActor
): Promise<Found> {
  if (!(await mayChangeProjects(users, actor)))
    return refuse({ code: 'not_permitted', message: PROJECT_CHANGE_FORBIDDEN });
  const reference = resolveProjectReference(await codebases.listCodebaseClaims(), selector);
  if (reference.kind === 'ambiguous')
    return refuse({
      code: 'ambiguous_project',
      message: ambiguousProjectNameMessage(selector, reference.candidates),
      candidates: reference.candidates.map(({ id, name }) => ({ id, name })),
    });
  const project =
    reference.kind === 'found' ? await codebases.getCodebase(reference.project.id) : null;
  if (project === null)
    return refuse({
      code: 'unknown_project',
      message: `No project is registered as '${selector}'. archon project list shows them.`,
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
  project: projectSchema,
  /** The stored base branch; null follows the remote's default branch. */
  baseBranch: z.string().nullable(),
});

/**
 * Pin a project's base branch, or clear it to follow the remote default, by the rule
 * registration applies (`setProjectBaseBranch`).
 */
const setBaseBranch = operation(operatorDeclarations.setBaseBranch, {
  input: setBaseBranchInputSchema,
  result: setBaseBranchResultSchema,
  refusals: {
    set: projectRefusals,
    codes: [
      'not_permitted',
      'unknown_project',
      'ambiguous_project',
      'base_branch_invalid',
      'base_branch_not_found',
    ],
  },
  run: async ({ projects }, input, actor) => {
    const found = await findProject(projects, input.project, actor);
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

export const removeProjectResultSchema = z.object({ removed: projectSchema });

/** Remove a project through `deleteProject`, the one owner of removal and its refusals. */
const removeProject = operation(operatorDeclarations.removeProject, {
  input: removeProjectInputSchema,
  result: removeProjectResultSchema,
  refusals: {
    set: projectRefusals,
    codes: ['not_permitted', 'unknown_project', 'ambiguous_project', ...REMOVAL_CODES],
  },
  run: async ({ projects }, input, actor) => {
    const found = await findProject(projects, input.project, actor);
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
export const projectOperationEntries = { setBaseBranch, removeProject } as const;
