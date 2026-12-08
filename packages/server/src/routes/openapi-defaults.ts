/**
 * Shared OpenAPIHono configuration used by both the server and tests.
 */
import type { OpenAPIHono, z } from '@hono/zod-openapi';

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
