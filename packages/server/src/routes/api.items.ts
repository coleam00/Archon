/**
 * GET /api/items/window: a page of the project's items with a run started in a window, or all
 * of them (`readItemWindow`). Every other read or write of an item is an operator operation,
 * served from the table (`/api/item/get`, `/api/item/end`, `/api/ruling/record`).
 *
 * A `project` that names no one registered project is refused as the item operations refuse
 * it: the same `{ error, refusal }` body, at the status its refusal kind has on every route.
 */
import type { RouteStores } from '../services/route-stores';
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import * as codebaseDb from '@archon/core/db/codebases';
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import { resolveTargetProject } from '@archon/core/operations/run-target';
import { windowItemSchema } from '@archon/workflows/item-read';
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
import { itemWindowQuerySchema } from './schemas/workflow.schemas';

/** GET /api/items/window response: a page of items, as `archon workflow items --json`. */
// A listed item is its own component, so a client names it apart from the read of one item.
const itemWindowResponseSchema = itemWindowSchema
  .extend({ items: z.array(windowItemSchema.meta({ id: 'WindowItem' })) })
  .meta({ id: 'ItemWindow' });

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

export function registerItemRoutes(
  app: OpenAPIHono,
  { store, records }: Pick<RouteStores, 'store' | 'records'>
): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);
  const source = attentionQueueSource(store, records.isolation);

  registerOpenApiRoute(getItemWindowRoute, async c => {
    const { project: spec, all, ...query } = getValidatedQuery(c, itemWindowQuerySchema);
    try {
      const resolved = await resolveTargetProject(codebaseDb, spec);
      if (!resolved.ok) return refuseProject(c, resolved.refusal);
      const { key } = resolved.project;
      return c.json(await readItemWindow(source, key, { ...query, all: all === 'true' }));
    } catch (error) {
      if (error instanceof ItemWindowQueryError) return apiError(c, 400, error.message);
      getLog().error({ err: error }, 'api.item_window_read_failed');
      return apiError(c, 500, 'Failed to read the items');
    }
  });
}
