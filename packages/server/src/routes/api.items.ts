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
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import * as codebaseDb from '@archon/core/db/codebases';
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusalKinds,
  resolveItemProject,
  unknownProjectRefusalSchema,
} from '@archon/core/operations/run-target';
import { createWorkflowHostStore } from '@archon/core/workflows/sql-host';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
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
  REFUSAL_KIND_STATUS,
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

/** A refused project, as the item operations answer it: `error` is the refusal's message. */
const unknownProjectErrorSchema = z.object({
  error: z.string(),
  refusal: unknownProjectRefusalSchema,
});
const projectAmbiguousErrorSchema = z.object({
  error: z.string(),
  refusal: projectAmbiguousRefusalSchema,
});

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

type ProjectRefusal = Extract<
  Awaited<ReturnType<typeof resolveItemProject>>,
  { ok: false }
>['refusal'];

/**
 * The key of the project a request names, or the item target's refusal (no registered project,
 * an ambiguous name). Reading the codebases can still throw, a 500.
 */
async function projectKeyOf(spec: string): Promise<{ key: string } | { refusal: ProjectRefusal }> {
  const resolved = await resolveItemProject(codebaseDb, spec);
  return resolved.ok ? { key: resolved.project.key } : { refusal: resolved.refusal };
}

/** Answer a project refusal as the item operations do: its body, at its kind's status. */
function refuseProject(c: Context, refusal: ProjectRefusal): Response {
  return c.json(
    { error: refusal.message, refusal },
    REFUSAL_KIND_STATUS[projectTargetRefusalKinds[refusal.code]]
  );
}

export function registerItemRoutes(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);
  const source = attentionQueueSource(createWorkflowStore(), createWorkflowHostStore().isolation);

  registerOpenApiRoute(getItemRoute, async c => {
    const query = getValidatedQuery(c, itemReadQuerySchema);
    try {
      const project = await projectKeyOf(query.project);
      if ('refusal' in project) return refuseProject(c, project.refusal);
      const projectKey = project.key;
      const read = await readItem(source, projectKey, query.key);
      if (read === null) return apiError(c, 404, `No item '${query.key}' in project ${projectKey}`);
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
