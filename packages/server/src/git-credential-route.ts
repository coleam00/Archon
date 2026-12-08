import { type OpenAPIHono, z } from '@hono/zod-openapi';
import type { GitHubAdapter } from '@archon/adapters';
import { parseGitCredentialPath } from './github-auth-bootstrap';
import { getLog } from './server-log';

// Request schema for /internal/git-credential. Validates the small
// protocol/host/path payload the credential helper sends. Inline declaration
// because the endpoint is a one-off internal surface (not part of the
// OpenAPI-published API), so it doesn't belong in routes/schemas/.
const gitCredentialRequestSchema = z.object({
  protocol: z.string(),
  host: z.string(),
  path: z.string().optional(),
});

/**
 * Internal endpoint: git credential helper.
 *
 * SECURITY: hands out live installation access tokens to anyone who can hit
 * this URL. MUST be exposed on 127.0.0.1 only — the reverse proxy in front
 * of Archon must NOT forward `/internal/*`. assertInternalEndpointBind (index.ts) refuses
 * to start the server (fatal error) when the operator binds to a non-loopback
 * host with App mode active, unless ARCHON_ALLOW_INTERNAL_ON_PUBLIC_BIND=1.
 */
export function registerGitCredentialRoute(
  app: OpenAPIHono,
  github: Pick<GitHubAdapter, 'getGitHubHost' | 'getInstallationToken'>
): void {
  app.post('/internal/git-credential', async c => {
    try {
      const raw = await c.req.json().catch(() => null);
      const parseResult = gitCredentialRequestSchema.safeParse(raw);
      // A token goes only to the adapter's GitHub host, over its scheme and port.
      if (
        !parseResult.success ||
        `${parseResult.data.protocol}://${parseResult.data.host}`.toLowerCase() !==
          github.getGitHubHost().webUrl
      ) {
        return c.json({ error: 'unsupported host' }, 400);
      }
      const parsed = parseGitCredentialPath(parseResult.data.path ?? '');
      if (!parsed) {
        return c.json({ error: 'unparseable path' }, 400);
      }
      const token = await github.getInstallationToken(parsed.owner, parsed.repo);
      return c.json({ token });
    } catch (err) {
      // ERROR (not WARN): this is a live credential-vending failure. If we
      // can't issue a token, every workflow `git push` and `gh` call against
      // that repo will start failing — operators need this surfaced loudly.
      getLog().error({ err }, 'internal.git_credential_resolve_failed');
      return c.json({ error: 'resolution failed' }, 500);
    }
  });
  getLog().info('internal_git_credential_endpoint_registered');
}
