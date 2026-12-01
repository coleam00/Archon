import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi';
import { routeLearningEnabled } from '@archon/core/config/route-learning';
import { dismissRouteSuggestion, getRouteSuggestion } from '@archon/core/db/route-misses';
import { routeSuggestionSchema } from '@archon/core/schemas/route-suggestion';
import { codebaseIdParamsSchema } from './schemas/codebase.schemas';
import { requireConversationVisibility } from './api-request-auth';
import {
  apiError,
  getLog,
  getValidatedBody,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';

const schemaName = 'RouteSuggestion';
const suggestionSchema = routeSuggestionSchema.openapi(schemaName);

export const routeSuggestionResponseSchema = z.object({
  suggestion: z.union([suggestionSchema, z.literal(null)]).openapi({
    anyOf: [
      { $ref: `#/components/schemas/${schemaName}` },
      { type: 'object', nullable: true, enum: [null] },
    ],
  }),
});

const errors = {
  401: jsonError('Authentication required'),
  503: jsonError('Identity unavailable'),
  500: jsonError('Database error'),
};

export function registerRouteSuggestionRoutes(app: OpenAPIHono): void {
  app.openAPIRegistry.register(schemaName, suggestionSchema);
  const register = openApiRouteRegistrar(app);
  register(
    createRoute({
      method: 'get',
      path: '/api/codebases/{id}/route-suggestion',
      tags: ['Codebases'],
      summary: 'Get one workflow route or dedicated agent suggestion supported by visible cases',
      request: { params: codebaseIdParamsSchema },
      responses: {
        200: {
          content: {
            'application/json': { schema: routeSuggestionResponseSchema },
          },
          description: 'Suggestion or null',
        },
        ...errors,
      },
    }),
    async c => {
      const visibility = await requireConversationVisibility(c);
      if ('error' in visibility) return visibility.error;
      try {
        const suggestion = routeLearningEnabled()
          ? await getRouteSuggestion(c.req.param('id') ?? '', visibility)
          : null;
        return c.json({ suggestion });
      } catch (err) {
        getLog().error({ err }, 'route_suggestion.read_failed');
        return apiError(c, 500, 'Could not load routing suggestion');
      }
    }
  );

  register(
    createRoute({
      method: 'post',
      path: '/api/codebases/{id}/route-suggestion/dismiss',
      tags: ['Codebases'],
      summary: 'Dismiss the displayed evidence for this viewer',
      request: {
        params: codebaseIdParamsSchema,
        body: { required: true, content: { 'application/json': { schema: suggestionSchema } } },
      },
      responses: {
        200: {
          content: { 'application/json': { schema: z.object({ dismissed: z.literal(true) }) } },
          description: 'Dismissed',
        },
        ...errors,
      },
    }),
    async c => {
      const visibility = await requireConversationVisibility(c);
      if ('error' in visibility) return visibility.error;
      try {
        await dismissRouteSuggestion(
          c.req.param('id') ?? '',
          visibility,
          getValidatedBody(c, suggestionSchema)
        );
        return c.json({ dismissed: true });
      } catch (err) {
        getLog().error({ err }, 'route_suggestion.dismiss_failed');
        return apiError(c, 500, 'Could not dismiss routing suggestion');
      }
    }
  );
}
