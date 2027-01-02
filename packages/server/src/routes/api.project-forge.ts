import { type OpenAPIHono, createRoute } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { ProjectCodebase } from '@archon/core/services/project-forge-access';
import type { ProjectForgeReader } from '../services/project-forge';
import {
  apiError,
  getLog,
  getValidatedQuery,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import { codebaseIdParamsSchema } from './schemas/codebase.schemas';
import { projectForgeQuerySchema, projectForgeSchema } from './schemas/forge.schemas';

const getProjectForgeRoute = createRoute({
  method: 'get',
  path: '/api/codebases/{id}/forge',
  tags: ['Codebases'],
  summary: "A project's repository on its forge: facts, counts and the newest open items",
  request: { params: codebaseIdParamsSchema, query: projectForgeQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: projectForgeSchema } },
      description:
        'The forge state. A project with no forge and a failed forge read are states of this resource, not errors.',
    },
    401: jsonError('Authentication required'),
    404: jsonError('Codebase not found'),
    500: jsonError('Server error'),
    503: jsonError('The caller could not be identified'),
  },
});

export function registerProjectForgeRoute(
  app: OpenAPIHono,
  deps: {
    getCodebase: (id: string) => Promise<ProjectCodebase | null>;
    /**
     * Whose credential reads the forge: a user, no one on an install that does not require
     * one, or the response refusing a request whose caller could not be identified.
     */
    caller: (c: Context) => Promise<{ userId?: string } | { error: Response }>;
    readProjectForge: ProjectForgeReader;
  }
): void {
  openApiRouteRegistrar(app)(getProjectForgeRoute, async c => {
    const id = c.req.param('id') ?? '';
    const caller = await deps.caller(c);
    if ('error' in caller) return caller.error;
    try {
      const codebase = await deps.getCodebase(id);
      if (!codebase) return apiError(c, 404, 'Codebase not found');
      const { refresh } = getValidatedQuery(c, projectForgeQuerySchema);
      return c.json(
        await deps.readProjectForge(codebase, caller.userId, { refresh: refresh === 'true' })
      );
    } catch (error) {
      getLog().error({ err: error, codebaseId: id }, 'codebases.forge_read_failed');
      return apiError(c, 500, 'Failed to read the project forge');
    }
  });
}
