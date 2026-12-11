import { type OpenAPIHono, createRoute, type z } from '@hono/zod-openapi';
import {
  cloneRepository,
  type CloneOptions,
  inspectProjectBaseBranch,
  ProjectRegistrationError,
} from '@archon/core';
import { assertAbsoluteDefaultCwd } from '@archon/core/db/codebase-path';
import * as codebaseDb from '@archon/core/db/codebases';
import * as envVarDb from '@archon/core/db/env-vars';
import { listItemPacks } from '@archon/core/db/items';
import * as isolationEnvDb from '@archon/core/db/isolation-environments';
import {
  deleteProject,
  projectRemovalRefusalOf,
  type ProjectRemovalRefusal,
} from '@archon/core/operations/project-delete';
import { setProjectBaseBranch } from '@archon/core/operations/project-base-branch';
import { remoteIdentity } from '@archon/core/services/project-registration-identity';
import {
  inspectLocalProject,
  ProjectKindDetectionError,
  registerLocalProject,
  type LocalProjectRegistration,
} from '@archon/core/handlers/register-local-project';
import { ConfiguredBaseBranchNotFoundError } from '@archon/git';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import {
  apiError,
  getLog,
  getValidatedBody,
  getValidatedQuery,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import { toApiCodebase } from './api-serializers';
import {
  codebaseListResponseSchema,
  codebaseSchema,
  codebaseIdParamsSchema,
  addCodebaseBodySchema,
  updateCodebaseBodySchema,
  inspectBaseBranchBodySchema,
  inspectBaseBranchResponseSchema,
  deleteCodebaseQuerySchema,
  deleteCodebaseResponseSchema,
  codebaseEnvVarsResponseSchema,
  setEnvVarBodySchema,
  codebaseEnvVarParamsSchema,
  envVarMutationResponseSchema,
} from './schemas/codebase.schemas';
import { codebaseEnvironmentsResponseSchema } from './schemas/config.schemas';

const listCodebasesRoute = createRoute({
  method: 'get',
  path: '/api/codebases',
  tags: ['Codebases'],
  summary: 'List codebases with the newest representative of each resolved repository remote',
  responses: {
    200: {
      content: { 'application/json': { schema: codebaseListResponseSchema } },
      description: 'OK',
    },
    500: jsonError('Server error'),
  },
});

const getCodebaseRoute = createRoute({
  method: 'get',
  path: '/api/codebases/{id}',
  tags: ['Codebases'],
  summary: 'Get a codebase by ID',
  request: { params: codebaseIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: codebaseSchema } },
      description: 'Codebase',
    },
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const inspectBaseBranchRoute = createRoute({
  method: 'post',
  path: '/api/codebases/base-branch',
  tags: ['Codebases'],
  summary: 'Inspect the remote default without registering a project',
  request: {
    body: {
      content: { 'application/json': { schema: inspectBaseBranchBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: inspectBaseBranchResponseSchema } },
      description: 'Base branch inspection',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const addCodebaseRoute = createRoute({
  method: 'post',
  path: '/api/codebases',
  tags: ['Codebases'],
  summary: 'Register a codebase (clone from URL or register local path)',
  request: {
    body: {
      content: { 'application/json': { schema: addCodebaseBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: codebaseSchema } },
      description: 'Codebase already existed',
    },
    201: {
      content: { 'application/json': { schema: codebaseSchema } },
      description: 'Codebase created',
    },
    400: jsonError('Bad request'),
    422: jsonError('The path is in no git repository and the request did not set "folder": true'),
    500: jsonError('Server error'),
  },
});

const updateCodebaseRoute = createRoute({
  method: 'patch',
  path: '/api/codebases/{id}',
  tags: ['Codebases'],
  summary: 'Rename a codebase or set its base branch',
  description:
    '`base_branch` is applied first, then `name`. A base branch is refused with 400 for a folder ' +
    "project, an invalid branch name, or a branch the project's reachable remote lacks. A rename is " +
    'refused with 409 when another codebase already uses the name, or when the new name would move ' +
    'the project storage (worktrees, state, logs, artifacts). A refused rename keeps a base branch ' +
    'the same request set; both changes are idempotent, so a retry converges.',
  request: {
    params: codebaseIdParamsSchema,
    body: {
      content: { 'application/json': { schema: updateCodebaseBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: codebaseSchema } },
      description: 'Updated codebase',
    },
    400: jsonError(
      'Empty body, or a base branch refused for a folder project, an invalid name, or a branch the remote lacks'
    ),
    404: jsonError('Codebase not found'),
    409: jsonError('Name already used, or the rename would move project storage'),
    500: jsonError('Server error'),
  },
});

const deleteCodebaseRoute = createRoute({
  method: 'delete',
  path: '/api/codebases/{id}',
  tags: ['Codebases'],
  summary: 'Delete a codebase and clean up associated resources',
  request: { params: codebaseIdParamsSchema, query: deleteCodebaseQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: deleteCodebaseResponseSchema } },
      description: 'Deleted',
    },
    400: jsonError('Invalid force value: only "true" or "false" is accepted'),
    404: jsonError('Not found'),
    409: jsonError(
      "The project is kept. Refused before anything is removed when: active container environments remain; a run, a waiting start, or open asks or waits hold one of its worktrees, or one of its runs works in the managed clone (retry with force=true to remove them anyway); the managed clone holds another registered project or another project's worktree (force=true removes the clone with them), or a path that check must resolve cannot be read; or a worktree's registration changed, or another process is removing it, when the deletion claims it. Refused after the project's worktrees were removed from disk when the final check before the registration is deleted finds an active container or worktree environment of the project, or a removed worktree's registration changed before it was retired. An error naming active worktree environments always comes after that removal; one naming active containers or a changed worktree registration can come from either point and does not say which. Retrying finishes the removal once the conflict is resolved"
    ),
    500: jsonError('Server error'),
  },
});

/**
 * HTTP's status for each removal refusal; chat shows only the message. 409: the request
 * conflicts with the project's current state and a retry can succeed. 500: a worktree or
 * the managed clone could not be removed from disk.
 */
const PROJECT_REMOVAL_REFUSAL_STATUS = {
  checkouts_held: 409,
  clone_holds_other_checkouts: 409,
  clone_path_unreadable: 409,
  active_containers: 409,
  active_worktrees: 409,
  registration_changed: 409,
  worktree_cleanup_failed: 500,
  workspace_retained: 500,
} as const satisfies Record<ProjectRemovalRefusal['kind'], 409 | 500>;

const listEnvVarsRoute = createRoute({
  method: 'get',
  path: '/api/codebases/{id}/env',
  tags: ['Codebases'],
  summary: 'List env vars for a codebase',
  request: { params: codebaseIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: codebaseEnvVarsResponseSchema } },
      description: 'Env vars for codebase',
    },
    404: jsonError('Codebase not found'),
  },
});

const setEnvVarRoute = createRoute({
  method: 'put',
  path: '/api/codebases/{id}/env',
  tags: ['Codebases'],
  summary: 'Set (upsert) an env var for a codebase',
  request: {
    params: codebaseIdParamsSchema,
    body: { content: { 'application/json': { schema: setEnvVarBodySchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: envVarMutationResponseSchema } },
      description: 'Env var set',
    },
    404: jsonError('Codebase not found'),
  },
});

const deleteEnvVarRoute = createRoute({
  method: 'delete',
  path: '/api/codebases/{id}/env/{key}',
  tags: ['Codebases'],
  summary: 'Delete an env var from a codebase',
  request: { params: codebaseEnvVarParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: envVarMutationResponseSchema } },
      description: 'Env var deleted',
    },
    404: jsonError('Codebase not found'),
  },
});

const getCodebaseEnvironmentsRoute = createRoute({
  method: 'get',
  path: '/api/codebases/{id}/environments',
  tags: ['Codebases'],
  summary: 'List isolation environments for a codebase',
  request: { params: codebaseIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: codebaseEnvironmentsResponseSchema } },
      description: 'List of isolation environments',
    },
    404: jsonError('Codebase not found'),
    500: jsonError('Server error'),
  },
});

async function registerRequestedProject(
  body: z.infer<typeof addCodebaseBodySchema>,
  registration: Pick<CloneOptions, 'githubAppAuth'>
): Promise<LocalProjectRegistration> {
  const baseBranch = body.base_branch ?? undefined;
  if ('url' in body) {
    return {
      status: 'registered',
      result: await cloneRepository(body.url, { ...registration, baseBranch }),
    };
  }
  return registerLocalProject(codebaseDb, { path: body.path, folder: body.folder, baseBranch });
}

export function registerCodebaseRoutes(
  app: OpenAPIHono,
  registration: Pick<CloneOptions, 'githubAppAuth'>
): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/codebases - List codebases
  registerOpenApiRoute(listCodebasesRoute, async c => {
    try {
      const codebases = await codebaseDb.listCodebaseClaims();

      const seen = new Map<string, (typeof codebases)[number]>();
      const deduped: (typeof codebases)[number][] = [];
      for (const cb of codebases) {
        let key: string;
        try {
          assertAbsoluteDefaultCwd(cb.default_cwd, cb.name);
          if (cb.kind === 'folder' || !cb.repository_url) {
            deduped.push(cb);
            continue;
          }
          key = await remoteIdentity(cb.repository_url, cb.default_cwd);
        } catch (error) {
          getLog().warn(
            { err: error, codebaseId: cb.id, codebaseName: cb.name },
            'list_codebases_remote_identity_unavailable'
          );
          // Unknown identity cannot establish equality and must not hide a project.
          deduped.push(cb);
          continue;
        }
        const existing = seen.get(key);
        if (!existing || cb.updated_at > existing.updated_at) {
          seen.set(key, cb);
        }
      }
      deduped.push(...seen.values());
      deduped.sort((a, b) => a.name.localeCompare(b.name));

      // The pack scan reads every item run; when it fails the list still serves, with the
      // one field it feeds unknown (null), not a 500 for every project.
      let itemPacks: ReadonlyMap<string, string[]> | null;
      try {
        itemPacks = await listItemPacks();
      } catch (error) {
        getLog().warn({ err: error }, 'list_codebases_item_packs_failed');
        itemPacks = null;
      }
      return c.json(
        deduped.map(cb => ({
          ...toApiCodebase(cb),
          item_packs:
            itemPacks === null
              ? null
              : (itemPacks.get(projectKeyForCodebase(cb, cb.default_cwd)) ?? []),
        }))
      );
    } catch (error) {
      getLog().error({ err: error }, 'list_codebases_failed');
      return apiError(c, 500, 'Failed to list codebases');
    }
  });

  // GET /api/codebases/:id - Codebase detail
  registerOpenApiRoute(getCodebaseRoute, async c => {
    try {
      const codebase = await codebaseDb.getCodebase(c.req.param('id') ?? '');
      if (!codebase) {
        return apiError(c, 404, 'Codebase not found');
      }
      return c.json(toApiCodebase(codebase));
    } catch (error) {
      getLog().error({ err: error }, 'get_codebase_failed');
      return apiError(c, 500, 'Failed to get codebase');
    }
  });

  registerOpenApiRoute(inspectBaseBranchRoute, async c => {
    const body = getValidatedBody(c, inspectBaseBranchBodySchema);
    try {
      const inspection =
        'path' in body && body.path !== undefined
          ? await inspectLocalProject(codebaseDb, body.path, registration)
          : await inspectProjectBaseBranch(body, registration);
      return c.json(inspection, 200);
    } catch (error) {
      if (error instanceof ProjectRegistrationError) return apiError(c, 400, error.message);
      getLog().error({ err: error }, 'inspect_base_branch_failed');
      return apiError(c, 500, `Failed to inspect base branch: ${(error as Error).message}`);
    }
  });

  // POST /api/codebases - Add a project (clone from URL or register local path)
  registerOpenApiRoute(addCodebaseRoute, async c => {
    const body = getValidatedBody(c, addCodebaseBodySchema);

    try {
      const registered = await registerRequestedProject(body, registration);
      if (registered.status === 'not_a_repository') {
        return apiError(
          c,
          422,
          `Not a git repository: ${registered.path}`,
          'Send "folder": true to register it as a folder project.'
        );
      }
      const { result } = registered;

      // Fetch the full codebase record for a consistent response
      const codebase = await codebaseDb.getCodebase(result.codebaseId);
      if (!codebase) {
        return apiError(c, 500, 'Codebase created but not found');
      }

      return c.json(toApiCodebase(codebase), result.alreadyExisted ? 200 : 201);
    } catch (error) {
      if (error instanceof ProjectKindDetectionError) {
        getLog().warn({ err: error }, 'api.add_codebase_repo_detect_failed');
        return apiError(c, 500, error.message);
      }
      if (
        error instanceof ProjectRegistrationError ||
        error instanceof ConfiguredBaseBranchNotFoundError
      )
        return apiError(c, 400, error.message);
      getLog().error({ err: error }, 'add_codebase_failed');
      return apiError(
        c,
        500,
        `Failed to add codebase: ${(error as Error).message ?? 'unknown error'}`
      );
    }
  });

  // PATCH /api/codebases/:id - Rename a project or set its base branch
  registerOpenApiRoute(updateCodebaseRoute, async c => {
    const id = c.req.param('id') ?? '';
    const { name, base_branch } = getValidatedBody(c, updateCodebaseBodySchema);
    try {
      let codebase = await codebaseDb.getCodebase(id);
      if (!codebase) return apiError(c, 404, 'Codebase not found');
      if (base_branch !== undefined)
        codebase = await setProjectBaseBranch(codebaseDb, codebase, base_branch);
      if (name !== undefined) codebase = await codebaseDb.renameCodebase(id, name);
      return c.json(toApiCodebase(codebase), 200);
    } catch (error) {
      if (error instanceof codebaseDb.CodebaseNotFoundError) {
        return apiError(c, 404, 'Codebase not found');
      }
      if (
        error instanceof ProjectRegistrationError ||
        error instanceof ConfiguredBaseBranchNotFoundError
      ) {
        return apiError(c, 400, error.message);
      }
      if (
        error instanceof codebaseDb.CodebaseNameTakenError ||
        error instanceof codebaseDb.CodebaseStorageIdentityChangeError
      ) {
        return apiError(c, 409, error.message);
      }
      getLog().error({ err: error, codebaseId: id }, 'update_codebase_failed');
      return apiError(c, 500, 'Failed to update codebase');
    }
  });

  // DELETE /api/codebases/:id - Delete a project and clean up
  registerOpenApiRoute(deleteCodebaseRoute, async c => {
    const id = c.req.param('id') ?? '';
    const { force } = getValidatedQuery(c, deleteCodebaseQuerySchema);
    try {
      const codebase = await codebaseDb.getCodebase(id);
      if (!codebase) {
        return apiError(c, 404, 'Codebase not found');
      }
      await deleteProject(codebase, { force: force === 'true' });
      return c.json({ success: true });
    } catch (error) {
      const refusal = projectRemovalRefusalOf(error);
      if (refusal)
        return apiError(c, PROJECT_REMOVAL_REFUSAL_STATUS[refusal.kind], refusal.message);
      getLog().error({ err: error }, 'delete_codebase_failed');
      return apiError(c, 500, 'Failed to delete codebase');
    }
  });

  // GET /api/codebases/:id/env - List env var keys for a codebase (values never returned)
  registerOpenApiRoute(listEnvVarsRoute, async c => {
    const id = c.req.param('id') ?? '';
    try {
      const codebase = await codebaseDb.getCodebase(id);
      if (!codebase) return apiError(c, 404, 'Codebase not found');
      const envVars = await envVarDb.getCodebaseEnvVars(id);
      return c.json({ keys: Object.keys(envVars) });
    } catch (error) {
      getLog().error({ err: error, codebaseId: id }, 'list_env_vars_failed');
      return apiError(c, 500, 'Failed to list env vars');
    }
  });

  // PUT /api/codebases/:id/env - Set (upsert) an env var
  registerOpenApiRoute(setEnvVarRoute, async c => {
    const id = c.req.param('id') ?? '';
    try {
      const body = getValidatedBody(c, setEnvVarBodySchema);
      const codebase = await codebaseDb.getCodebase(id);
      if (!codebase) return apiError(c, 404, 'Codebase not found');
      await envVarDb.setCodebaseEnvVar(id, body.key, body.value);
      return c.json({ success: true });
    } catch (error) {
      getLog().error({ err: error, codebaseId: id }, 'set_env_var_failed');
      return apiError(c, 500, 'Failed to set env var');
    }
  });

  // DELETE /api/codebases/:id/env/:key - Delete an env var
  registerOpenApiRoute(deleteEnvVarRoute, async c => {
    const id = c.req.param('id') ?? '';
    const key = c.req.param('key') ?? '';
    try {
      const codebase = await codebaseDb.getCodebase(id);
      if (!codebase) return apiError(c, 404, 'Codebase not found');
      await envVarDb.deleteCodebaseEnvVar(id, key);
      return c.json({ success: true });
    } catch (error) {
      getLog().error({ err: error, codebaseId: id, key }, 'delete_env_var_failed');
      return apiError(c, 500, 'Failed to delete env var');
    }
  });
}

export function registerCodebaseEnvironmentRoute(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/codebases/:id/environments - List isolation environments for a codebase
  registerOpenApiRoute(getCodebaseEnvironmentsRoute, async c => {
    try {
      const { id } = c.req.param();
      const codebase = await codebaseDb.getCodebase(id);
      if (!codebase) {
        return apiError(c, 404, 'Codebase not found');
      }

      const environments = await isolationEnvDb.listByCodebaseWithAge(id);
      return c.json({ environments });
    } catch (error) {
      getLog().error({ err: error }, 'codebases.environments_list_failed');
      return apiError(c, 500, 'Failed to list environments');
    }
  });
}
