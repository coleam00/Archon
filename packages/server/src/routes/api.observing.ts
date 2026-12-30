/**
 * GET /api/observing: the last pass the installed wake watcher recorded. Which sources and
 * bindings the install watches, and by whom, is the event list's (`GET /api/event/list`). It
 * does not say whether a scheduler job runs the watcher: `archon workflow wake schedule status`
 * does.
 */
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { wakeLastPassSchema, type WakeLastPassRead } from '@archon/core/workflows/wake-last-pass';
import { jsonError, openApiRouteRegistrar } from './api-route-kit';

export const observingResponseSchema = z
  .object({
    /** The wake watcher's last recorded pass; null when none is recorded or it does not read. */
    lastPass: wakeLastPassSchema.nullable(),
    /** Why the last-pass record could not be read, when it exists but does not read; else null. */
    lastPassUnreadable: z.string().nullable(),
  })
  .openapi('Observing');

const getObservingRoute = createRoute({
  method: 'get',
  path: '/api/observing',
  tags: ['Workflows'],
  summary: 'The last pass the installed wake watcher recorded',
  responses: {
    200: {
      content: { 'application/json': { schema: observingResponseSchema } },
      description: 'OK',
    },
    500: jsonError('Server error'),
  },
});

export function registerObservingRoute(
  app: OpenAPIHono,
  deps: {
    lastPass: () => Promise<WakeLastPassRead>;
  }
): void {
  openApiRouteRegistrar(app)(getObservingRoute, async c => {
    const recorded = await deps.lastPass();
    return c.json({
      lastPass: recorded.kind === 'read' ? recorded.pass : null,
      lastPassUnreadable: recorded.kind === 'unreadable' ? recorded.reason : null,
    });
  });
}
