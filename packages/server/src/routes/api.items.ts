/**
 * GET /api/items: read one item, its runs, open questions, and answers with rulings
 * (`readItem`). GET /api/items/window: a page of the project's items with a run started in
 * a window, or all of them (`readItemWindow`). Ending an item and its rulings are operator
 * operations, served from the table (`/api/item/end`, `/api/ruling/record`,
 * `/api/ruling/withdraw`).
 *
 * A `project` that names no one registered project is refused as the item operations refuse
 * it: the same `{ error, refusal }` body, at the status its refusal kind has on every route.
 */
import type { RouteStores } from '../services/route-stores';
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import * as codebaseDb from '@archon/core/db/codebases';
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import {
  type ProjectTargetRefusal,
  resolveTargetProject,
} from '@archon/core/operations/run-target';
import { readItem, windowItemSchema } from '@archon/workflows/item-read';
import {
  ItemWindowQueryError,
  itemWindowSchema,
  readItemWindow,
} from '@archon/workflows/item-window';
import {
  apiError,
  getLog,
  getValidatedQuery,
  jsonError,
  openApiRouteRegistrar,
  projectAmbiguousErrorSchema,
  refuseProject,
  unknownProjectErrorSchema,
} from './api-route-kit';
import { errorSchema } from './schemas/common.schemas';
import {
  itemReadQuerySchema,
  itemReadResponseSchema,
  itemWindowQuerySchema,
} from './schemas/workflow.schemas';

/** GET /api/items/window response: a page of items, as `archon workflow items --json`. */
// A listed item is its own component, so a client names it apart from the read of one item.
const itemWindowResponseSchema = itemWindowSchema
  .extend({ items: z.array(windowItemSchema.meta({ id: 'WindowItem' })) })
  .meta({ id: 'ItemWindow' });

const getItemRoute = createRoute({
  method: 'get',
  path: '/api/items',
  tags: ['Workflows'],
  summary: 'Read an item: its runs, open questions and answers, oldest first',
  request: { query: itemReadQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: itemReadResponseSchema } },
      description: 'The item',
    },
    400: {
      content: {
        'application/json': { schema: z.union([projectAmbiguousErrorSchema, errorSchema]) },
      },
      description: 'Bad request, or a project name several projects share (`refusal.candidates`)',
    },
    404: {
      content: {
        'application/json': { schema: z.union([unknownProjectErrorSchema, errorSchema]) },
      },
      description: 'No project matches `project` (`refusal`), or no item under that key in it',
    },
    500: jsonError('Server error'),
  },
});

const getItemWindowRoute = createRoute({
  method: 'get',
  path: '/api/items/window',
  tags: ['Workflows'],
  summary:
    "A page of a project's items with a run started in a window, each read without usage coverage",
  request: { query: itemWindowQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: itemWindowResponseSchema } },
      description: 'The page, with the cursor of the next one',
    },
    400: {
      content: {
        'application/json': { schema: z.union([projectAmbiguousErrorSchema, errorSchema]) },
      },
      description:
        'Bad request, a window or cursor that does not resolve, or a project name several projects share (`refusal.candidates`)',
    },
    404: {
      content: { 'application/json': { schema: unknownProjectErrorSchema } },
      description: 'No project matches `project`',
    },
    500: jsonError('Server error'),
  },
});

/**
 * The key and name of the project a request names, or the item target's refusal (no registered project,
 * an ambiguous name). Reading the codebases can still throw, a 500.
 */
async function projectKeyOf(
  spec: string
): Promise<{ key: string; name: string } | { refusal: ProjectTargetRefusal }> {
  const resolved = await resolveTargetProject(codebaseDb, spec);
  return resolved.ok
    ? { key: resolved.project.key, name: resolved.project.name }
    : { refusal: resolved.refusal };
}

export function registerItemRoutes(
  app: OpenAPIHono,
  { store, records }: Pick<RouteStores, 'store' | 'records'>
): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);
  const source = attentionQueueSource(store, records.isolation);

  registerOpenApiRoute(getItemRoute, async c => {
    const query = getValidatedQuery(c, itemReadQuerySchema);
    try {
      const project = await projectKeyOf(query.project);
      if ('refusal' in project) return refuseProject(c, project.refusal);
      const projectKey = project.key;
      const read = await readItem(source, projectKey, query.key);
      if (read === null)
        return apiError(c, 404, `No item '${query.key}' in project ${project.name}`);
      return c.json(read);
    } catch (error) {
      getLog().error({ err: error }, 'api.item_read_failed');
      return apiError(c, 500, 'Failed to read the item');
    }
  });

  registerOpenApiRoute(getItemWindowRoute, async c => {
    const { project: spec, all, ...query } = getValidatedQuery(c, itemWindowQuerySchema);
    try {
      const project = await projectKeyOf(spec);
      if ('refusal' in project) return refuseProject(c, project.refusal);
      return c.json(await readItemWindow(source, project.key, { ...query, all: all === 'true' }));
    } catch (error) {
      if (error instanceof ItemWindowQueryError) return apiError(c, 400, error.message);
      getLog().error({ err: error }, 'api.item_window_read_failed');
      return apiError(c, 500, 'Failed to read the items');
    }
  });
}
