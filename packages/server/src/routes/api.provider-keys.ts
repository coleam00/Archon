/**
 * The install's named AI credentials over HTTP (#6520): store an API key or a subscription
 * login under a vendor and a name, and remove one. Which credential the install or a project
 * spends, and the listing of credentials and defaults, are the operator table's
 * `credentialUse` and `credentialList` routes (`/api/credential/*`). Storing and removing a
 * credential changes what the install can spend, so only the operator or an admin may
 * (`createAdminRoute`).
 */
import { type OpenAPIHono, createRoute } from '@hono/zod-openapi';
import type { Context } from 'hono';
import {
  InvalidProviderKeyError,
  listConnectableVendors,
  buildAgentCredentialMatrix,
  normalizeCredentialVendor,
  SUBSCRIPTION_PROVIDERS,
  pollOAuth,
  installCredentialKinds,
} from '@archon/core';
import {
  apiError,
  getLog,
  getValidatedBody,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import { routeWriters } from '../services/route-writers';
import { adminCaller, createAdminRoute } from './route-access';
import {
  providerKeyListResponseSchema,
  providerKeyParamsSchema,
  providerKeyNamedParamsSchema,
  providerKeySetBodySchema,
  providerKeySetResponseSchema,
  providerKeyDeleteResponseSchema,
  providerOAuthStartBodySchema,
  providerOAuthStartResponseSchema,
  providerOAuthPollBodySchema,
  providerOAuthPollResponseSchema,
} from './schemas/provider-key.schemas';

const CHANGE_CREDENTIALS = 'change stored credentials';

const providerKeyListRoute = createRoute({
  method: 'get',
  path: '/api/auth/providers',
  tags: ['Auth'],
  summary: "The install's AI credential catalog and each agent's credential state",
  responses: {
    200: {
      content: { 'application/json': { schema: providerKeyListResponseSchema } },
      description:
        "The connectable vendors, and the agent credential matrix for the install's chosen " +
        'credentials. The credentials and defaults themselves are `GET /api/credential/list`.',
    },
  },
});

const providerKeySetRoute = createAdminRoute(CHANGE_CREDENTIALS, {
  method: 'put',
  path: '/api/auth/providers/{provider}/{name}',
  tags: ['Auth'],
  summary: 'Store an API key as a named credential of the install',
  request: {
    params: providerKeyNamedParamsSchema,
    body: { content: { 'application/json': { schema: providerKeySetBodySchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: providerKeySetResponseSchema } },
      description: 'Key stored (encrypted); the response carries no secret value',
    },
    400: jsonError('Unknown provider, invalid name or empty key'),
  },
});

const providerKeyDeleteRoute = createAdminRoute(CHANGE_CREDENTIALS, {
  method: 'delete',
  path: '/api/auth/providers/{provider}/{name}',
  tags: ['Auth'],
  summary: 'Remove a named credential of the install',
  request: { params: providerKeyNamedParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: providerKeyDeleteResponseSchema } },
      description:
        'Whether a credential was removed. A default that names it stays, so the runs it covers refuse.',
    },
  },
});

const providerOAuthStartRoute = createAdminRoute(CHANGE_CREDENTIALS, {
  method: 'post',
  path: '/api/auth/providers/{provider}/oauth/start',
  tags: ['Auth'],
  summary: 'Begin a subscription (OAuth) login, stored under a name when it completes',
  request: {
    params: providerKeyParamsSchema,
    body: { content: { 'application/json': { schema: providerOAuthStartBodySchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: providerOAuthStartResponseSchema } },
      description: 'Login session started (mode + URL/user-code)',
    },
    400: jsonError('Provider does not support subscription login, or the name is not valid'),
  },
});

const providerOAuthPollRoute = createAdminRoute(CHANGE_CREDENTIALS, {
  method: 'post',
  path: '/api/auth/providers/{provider}/oauth/poll',
  tags: ['Auth'],
  summary: 'Poll a subscription login session (submit pasted code for manual flows)',
  request: {
    params: providerKeyParamsSchema,
    body: { content: { 'application/json': { schema: providerOAuthPollBodySchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: providerOAuthPollResponseSchema } },
      description: 'Poll status',
    },
  },
});

/** The OAuth bridge's session owner: the user's id, or `operator` for the operator. */
function oauthOwner(c: Context): string {
  const caller = adminCaller(c);
  return caller.kind === 'user' ? caller.userId : 'operator';
}

export function registerProviderKeyRoutes(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // No response carries a secret value.
  registerOpenApiRoute(providerKeyListRoute, async c => {
    try {
      return c.json({
        available: listConnectableVendors(),
        subscriptionAvailable: [...SUBSCRIPTION_PROVIDERS].sort(),
        agents: buildAgentCredentialMatrix(await installCredentialKinds(), process.env),
      });
    } catch (err) {
      getLog().error({ err: err as Error }, 'auth.provider_keys_list_failed');
      return apiError(c, 500, 'Failed to read the stored credentials');
    }
  });

  registerOpenApiRoute(providerKeySetRoute, async c => {
    const provider = c.req.param('provider') ?? '';
    const name = c.req.param('name') ?? '';
    const { apiKey } = getValidatedBody(c, providerKeySetBodySchema);
    try {
      const result = await routeWriters.persistProviderApiKey(provider, name, apiKey);
      return c.json({ success: true, ...result });
    } catch (err) {
      if (err instanceof InvalidProviderKeyError) {
        // Caller error (unknown provider, bad name, blank key): the message is safe to surface.
        return apiError(c, 400, err.message);
      }
      // Encryption / DB failure — opaque 500, never echo the internal message.
      getLog().error({ err: err as Error, provider, name }, 'auth.provider_key_set_failed');
      return apiError(c, 500, 'Failed to store the credential');
    }
  });

  registerOpenApiRoute(providerKeyDeleteRoute, async c => {
    // Legacy agent-keyed ids normalize, so `DELETE .../claude/work` removes `anthropic/work`.
    const provider = normalizeCredentialVendor(c.req.param('provider') ?? '');
    const name = c.req.param('name') ?? '';
    try {
      return c.json({ success: await routeWriters.removeCredential(provider, name) });
    } catch (err) {
      getLog().error({ err: err as Error, provider, name }, 'auth.provider_key_delete_failed');
      return apiError(c, 500, 'Failed to remove the credential');
    }
  });

  // ---- Subscription (OAuth) connect: start + poll ----
  // The bridge holds the in-flight login() server-side; start returns the URL/user-code,
  // poll(code?) feeds a pasted code (manual flows) and reports status. No response carries
  // a secret. Paths are under /api/auth/providers/ so they're exempt from the Better Auth
  // catch-all (isArchonOwnedAuthPath).
  registerOpenApiRoute(providerOAuthStartRoute, async c => {
    // Normalize legacy agent-keyed ids ('claude' → 'anthropic') like every
    // other credential entry point — SUBSCRIPTION_PROVIDERS is vendor-keyed.
    const provider = normalizeCredentialVendor(c.req.param('provider') ?? '');
    if (!SUBSCRIPTION_PROVIDERS.has(provider)) {
      return apiError(
        c,
        400,
        `Provider '${provider}' does not support subscription login. ` +
          `Subscription providers: ${[...SUBSCRIPTION_PROVIDERS].sort().join(', ')}.`
      );
    }
    const { name } = getValidatedBody(c, providerOAuthStartBodySchema);
    try {
      return c.json(await routeWriters.startProviderOAuth(oauthOwner(c), provider, name));
    } catch (err) {
      if (err instanceof InvalidProviderKeyError) return apiError(c, 400, err.message);
      getLog().error({ err: err as Error, provider, name }, 'auth.provider_oauth_start_failed');
      return apiError(c, 500, 'Failed to start subscription login');
    }
  });

  registerOpenApiRoute(providerOAuthPollRoute, async c => {
    // The `:provider` path segment only keeps the OAuth routes under one prefix; poll itself
    // keys off sessionId and the session's owner, so a stranger's sessionId resolves to an
    // error status rather than another caller's login.
    const { sessionId, code } = getValidatedBody(c, providerOAuthPollBodySchema);
    return c.json(pollOAuth(sessionId, oauthOwner(c), code));
  });
}
