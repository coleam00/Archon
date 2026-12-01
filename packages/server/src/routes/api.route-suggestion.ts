import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi';
import { routeLearningEnabled } from '@archon/core/config/route-learning';
import { dismissRouteSuggestion, getRouteSuggestion } from '@archon/core/db/route-misses';
import { codebaseIdParamsSchema } from './schemas/codebase.schemas';
import { requireConversationVisibility } from './api-request-auth';
import {
  apiError,
  getLog,
  getValidatedBody,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';

const suggestionSchema = z
  .object({
    label: z.string().min(1).max(80),
    workflowName: z.string().min(1),
    cases: z
      .array(
        z.object({ missId: z.uuid(), runId: z.string().min(1), conversationId: z.string().min(1) })
      )
      .min(3),
  })
  .openapi('RouteSuggestion');

export const routeSuggestionResponseSchema = z.object({ suggestion: suggestionSchema.nullable() });

const errors = {
  401: jsonError('Authentication required'),
  503: jsonError('Identity unavailable'),
  500: jsonError('Database error'),
};

export function registerRouteSuggestionRoutes(app: OpenAPIHono): void {
  const register = openApiRouteRegistrar(app);
  register(
    createRoute({
      method: 'get',
      path: '/api/codebases/{id}/route-suggestion',
      tags: ['Codebases'],
      summary: 'Get one routing suggestion supported by cases visible to this caller',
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
