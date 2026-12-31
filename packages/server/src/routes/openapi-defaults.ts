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
  // The only HTTPExceptions a route raises are about its body: the validator's 400 for
  // unparsable JSON, and `@hono/zod-openapi`'s 415 for a body whose Content-Type is missing
  // or not one the route declares. No route validates a form body at runtime, and Archon code
  // throws none. Their messages are not forwarded, so no exception text reaches the client.
  // Both answer 400, the status the routes document for a refused body.
  if (err instanceof HTTPException && err.status === 400) {
    getLog().warn({ path: c.req.path, method: c.req.method }, 'request_body_malformed_json');
    return c.json({ error: 'Malformed JSON in request body' } satisfies ErrorResponse, 400);
  }
  if (err instanceof HTTPException && err.status === 415) {
    getLog().warn({ path: c.req.path, method: c.req.method }, 'request_body_media_type_refused');
    return c.json(
      {
        error:
          'Missing or unsupported Content-Type for the request body; send JSON as application/json',
      } satisfies ErrorResponse,
      400
    );
  }
  getLog().error({ err, path: c.req.path, method: c.req.method }, 'unhandled_request_error');
  return c.json({ error: 'Internal server error' } satisfies ErrorResponse, 500);
};
