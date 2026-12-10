/**
 * Shared OpenAPIHono configuration used by both the server and tests.
 */
import type { OpenAPIHono, z } from '@hono/zod-openapi';
import type { ErrorHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { getLog } from '../server-log';
import type { ErrorResponse } from './schemas/common.schemas';

type DefaultHook = NonNullable<ConstructorParameters<typeof OpenAPIHono>[0]>['defaultHook'];

/** The 400 error text for a refused body: each issue prefixed by its path, when it has one. */
export function formatValidationIssues(error: z.ZodError): string {
  return error.issues
    .map(i => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ');
}

/** Default validation-error hook: formats Zod issues as { error: string } with 400 status. */
export const validationErrorHook: DefaultHook = (result, c): Response | undefined => {
  if (!result.success) {
    return c.json({ error: formatValidationIssues(result.error) }, 400);
  }
  return undefined;
};

/** App-wide error handler: turns an error thrown during a request into the `{ error }` response. */
export const appErrorHandler: ErrorHandler = (err, c) => {
  // Hono raises a 4xx HTTPException only for a request it refused before any
  // handler ran, such as an unparsable JSON or form body. The status and Hono's
  // fixed message belong to the client; the message never holds body content.
  if (err instanceof HTTPException && err.status < 500) {
    getLog().warn(
      { path: c.req.path, method: c.req.method, status: err.status },
      'request_refused'
    );
    return c.json({ error: err.message } satisfies ErrorResponse, err.status);
  }
  getLog().error({ err, path: c.req.path, method: c.req.method }, 'unhandled_request_error');
  return c.json({ error: 'Internal server error' } satisfies ErrorResponse, 500);
};
