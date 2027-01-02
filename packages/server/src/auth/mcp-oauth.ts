/**
 * Whether `/mcp` offers OAuth sign-in to hosted MCP clients, and with what issuer, resource
 * and scopes. Better Auth's `mcp()` plugin (which wraps `@better-auth/oauth-provider`) serves
 * the discovery documents, the authorization and token endpoints, and formats the challenge;
 * this module only decides when it is on and fixes the identifiers it publishes, so
 * `buildAuth`, the `/mcp` gate, the bearer lookup and the well-known mounts all read one answer.
 *
 * What Better Auth 1.7 covers of the MCP 2026-07-28 authorization profile, and what the later
 * parts of issue 7934 owe:
 * - Protected-resource metadata (RFC 9728): `mcp()`. Covered.
 * - Authorization-server metadata (RFC 8414), PKCE S256, `iss` response parameter:
 *   `oauthProvider`. Covered. The issuer is `<public URL>/api/auth`, Better Auth's base, because
 *   tokens are opaque (`disableJwtPlugin`); RFC 8414 path insertion puts its document at
 *   `/.well-known/oauth-authorization-server/api/auth`.
 * - CIMD: `@better-auth/cimd` with `metadataProfile: 'mcp-2026-07-28'`. Covered: every https
 *   client id is fetched and validated (the document names that client id; redirect URIs and
 *   auth method are acceptable; 5 KB and 5 s caps). The fetch transport is app-supplied; Archon
 *   passes the package's own Node transport, which resolves DNS once, refuses non-public
 *   addresses, pins the connection and never follows a redirect.
 * - DCR: unauthenticated `/oauth2/register`. Covered. Better Auth's rate limiter, which Archon
 *   turns on and feeds the client address (./client-address), allows 5 registrations a minute
 *   per address, and a refusal answers in OAuth's shape (`asOAuthRateLimit`). The provider
 *   expires only client *secrets*; Archon adds idle client expiry and a cap on never-used
 *   clients (./mcp-oauth-client-expiry). It registers only the auth methods Archon advertises,
 *   and `none` for a client that names none (`archonMcpOAuthPlugin`). Without OAuth,
 *   registration answers 404 with the reason (`mountMcpOAuthDiscovery`).
 * - Tokens: access and refresh tokens are opaque, stored only as hashes with their resource and
 *   scopes, and returned with the `archon_at_` / `archon_rt_` prefixes (`MCP_OAUTH_TOKEN_PREFIX`),
 *   so a revoked grant stops on its next request. An access token records the web session it was
 *   granted from, and the provider treats it as inactive once that session ends; the refresh
 *   token (granted with `offline_access`) mints a new one.
 * - Refresh rotation: every refresh issues a new refresh token, and with
 *   `refreshTokenReuseInterval: 0` (`mcp()` allows 30 s by default) reusing an old one fails.
 * - Revocation: `/oauth2/revoke` (RFC 7009). Covered, with two corrections in Archon's plugin
 *   (`archonMcpOAuthPlugin` in ./instance): a revoked refresh token ends its whole grant, and a
 *   token the provider does not hold answers 200. An admin lists and revokes grants through the
 *   operator operations `oauthGrantList` and `oauthGrantRevoke`, over the grant store in
 *   `@archon/core/db/oauth-grants`.
 * - Token verification on `/mcp`: the bearer lookup (`routes/api-request-auth.ts`) asks the
 *   provider's own validator (`verifyMcpAccessToken` in ./instance), then checks the audience
 *   and that the token holds an operator scope. `requireMcpAuth` verifies JWTs only, so it is
 *   not used.
 * - Scopes and step-up: each tool needs the scope `mcpScopeFor` gives its operation's
 *   `readOnly`. The MCP SDK's per-tool `scopeChallenge` answers a call the token's scopes do not
 *   cover with a 403 `insufficient_scope`, and the `/mcp` route (`mcp/mcp-route.ts`) puts the
 *   same challenge in the tool result's `_meta["mcp/www_authenticate"]`, where ChatGPT and Codex
 *   read it.
 *
 * What the two documents advertise, exactly (mcp-oauth.conformance.test.ts pins the keys):
 * - Protected resource: `resource`, `authorization_servers` (the issuer),
 *   `bearer_methods_supported` (header), `scopes_supported` (operator:read, operator:write).
 * - Authorization server: `issuer`; `authorization_endpoint`, `token_endpoint`,
 *   `introspection_endpoint`, `revocation_endpoint` and `registration_endpoint` under the
 *   issuer, whatever host or scheme the request named (`forMcpOAuth`);
 *   `client_id_metadata_document_supported`; `scopes_supported` (the two operator scopes and
 *   `offline_access`); `response_types_supported` (code); `response_modes_supported` (query);
 *   `grant_types_supported` (authorization_code, refresh_token);
 *   `token_endpoint_auth_methods_supported` (`MCP_OAUTH_TOKEN_AUTH_METHODS`); the introspection
 *   and revocation auth methods and every `*_auth_signing_alg_values_supported` as the provider
 *   sets them; `code_challenge_methods_supported` (S256); `authorization_response_iss_parameter_supported`.
 * - Withheld: the provider always adds DPoP (`dpop_signing_alg_values_supported`) and
 *   back-channel logout, which it advertises even with `disableJwtPlugin`, where it cannot sign a
 *   logout token. Archon neither configures nor tests either, and the provider has no option to
 *   leave them out, so `MCP_OAUTH_WITHHELD_METADATA` strips them from both documents. A later
 *   part that tests one removes it from that list.
 */
import { createHash } from 'node:crypto';
import { createResourceServerChallenge } from '@better-auth/oauth-provider';
import { APIError } from 'better-auth/api';
import { publicUrl } from '@archon/paths/public-url';
import { isWebAuthEnabled } from './config';
import { isMcpLoginFreePath, isMcpPath } from './mcp-login-free-paths';

/** The scopes the token issuer uses for `/mcp`: one for the table's reads, one for the rest. */
export const MCP_OAUTH_SCOPES = ['operator:read', 'operator:write'] as const;
export type McpOAuthScope = (typeof MCP_OAUTH_SCOPES)[number];

/**
 * How a client may authenticate at the token endpoint. The metadata advertises these, and DCR
 * registers nothing else. The secret methods are here because hosted clients ask for them:
 * claude.ai has registered with `client_secret_post`.
 */
export const MCP_OAUTH_TOKEN_AUTH_METHODS = [
  'none',
  'client_secret_basic',
  'client_secret_post',
  'private_key_jwt',
] as const;
export type McpOAuthTokenAuthMethod = (typeof MCP_OAUTH_TOKEN_AUTH_METHODS)[number];

/** The scope an operation needs, from the operator table's `readOnly` for it. */
export function mcpScopeFor(readOnly: boolean): McpOAuthScope {
  return readOnly ? 'operator:read' : 'operator:write';
}

/**
 * Whether `granted` lets a caller use an operation that needs `needed`. `operator:write` covers
 * `operator:read`: a grant that may act may also see (the MCP spec has servers honour scope
 * hierarchies), so a write-only grant can still call `whoami`.
 */
export function mcpScopesCover(granted: readonly string[], needed: McpOAuthScope): boolean {
  return (
    granted.includes(needed) || (needed === 'operator:read' && granted.includes('operator:write'))
  );
}
/**
 * What the issued tokens start with, so an OAuth token reads differently from an operator token
 * (`archon_op_`) and the bearer lookup knows which store to ask. The prefix is not stored.
 */
export const MCP_OAUTH_TOKEN_PREFIX = {
  opaqueAccessToken: 'archon_at_',
  refreshToken: 'archon_rt_',
};

/**
 * What the provider stores of a token, given without its prefix, and what `verifyMcpAccessToken`
 * finds it by. It is the provider's own `'hashed'` form, so tokens stored under that setting
 * stay valid.
 */
export function mcpTokenHash(unprefixed: string): string {
  return createHash('sha256').update(unprefixed).digest('base64url');
}

export type McpOAuthOn = { kind: 'on'; issuer: string; resource: string };
export type McpOAuthOffReason = 'no_web_login' | 'no_public_url' | 'public_url_has_path';
export type McpOAuth = McpOAuthOn | { kind: 'off'; reason: McpOAuthOffReason };

/** What an operator does to turn OAuth sign-in on, per reason it is off. */
export const MCP_OAUTH_OFF_HINTS: Record<McpOAuthOffReason, string> = {
  no_web_login:
    'OAuth sign-in for hosted MCP clients needs web login (DATABASE_URL and BETTER_AUTH_SECRET); until then /mcp takes operator tokens only.',
  no_public_url:
    'OAuth sign-in for hosted MCP clients needs ARCHON_PUBLIC_URL; until then /mcp takes operator tokens only.',
  public_url_has_path:
    'OAuth sign-in for hosted MCP clients needs ARCHON_PUBLIC_URL at the root of its host, without a path; until then /mcp takes operator tokens only.',
};

/**
 * OAuth needs web login (Better Auth is the provider) and `ARCHON_PUBLIC_URL` at the root of
 * its host: the issuer is Better Auth's base under it, `<base>/api/auth`, and the resource is
 * `<base>/mcp`. Throws what `publicUrl` throws; boot has already refused such a value.
 */
export function resolveMcpOAuth(env: NodeJS.ProcessEnv = process.env): McpOAuth {
  if (!isWebAuthEnabled(env)) return { kind: 'off', reason: 'no_web_login' };
  const url = publicUrl(env);
  if (!url) return { kind: 'off', reason: 'no_public_url' };
  // Behind a base path the proxy strips the prefix, so Better Auth's endpoint URLs
  // (`<origin>/api/auth/oauth2/...`) and the RFC 8414 / 9728 well-known URLs at the origin
  // root would not reach this server. Advertising them would promise what it cannot honour.
  if (url.base !== url.origin) return { kind: 'off', reason: 'public_url_has_path' };
  return { kind: 'on', issuer: `${url.base}/api/auth`, resource: `${url.base}/mcp` };
}

/**
 * Whether `path` is one of the OAuth provider's login-free paths that Better Auth's
 * `/api/auth/*` handler answers: its endpoints and its document.
 */
export function isOAuthProviderPath(path: string): boolean {
  return path.startsWith('/api/auth/') && isMcpLoginFreePath(path);
}

/**
 * The steps of a hosted client's sign-in that can refuse it, by path. `login` is any sign-in or
 * sign-up; it concerns a client only when it resumes that client's authorization.
 */
const OAUTH_CLIENT_ENDPOINTS = {
  '/api/auth/oauth2/register': 'register',
  '/api/auth/oauth2/authorize': 'authorize',
  '/api/auth/sign-in/email': 'login',
  '/api/auth/sign-up/email': 'login',
  '/api/auth/oauth2/consent': 'consent',
  '/api/auth/oauth2/token': 'token',
} as const;
export type OAuthClientEndpoint =
  (typeof OAUTH_CLIENT_ENDPOINTS)[keyof typeof OAUTH_CLIENT_ENDPOINTS];

const ENDPOINT_BY_PATH = new Map<string, OAuthClientEndpoint>(
  Object.entries(OAUTH_CLIENT_ENDPOINTS)
);

/** Which of those steps `path` is, or null. */
export function oauthClientEndpoint(path: string): OAuthClientEndpoint | null {
  return ENDPOINT_BY_PATH.get(path) ?? null;
}

/**
 * `request` as Better Auth must see it: an OAuth-provider request (the discovery documents,
 * `/api/auth/oauth2/*`) is moved onto the public origin, any other request is returned as it
 * came. Better Auth derives the issuer, every endpoint URL and the base its handlers check
 * against from the request, because web login leaves its baseURL unset so a browser on
 * localhost still signs in. Without this, a TLS proxy forwarding plain http, or a client-chosen
 * Host, would put an issuer and addresses on the wire that do not reach this server.
 *
 * A sign-in or sign-up that resumes a client's authorization is not moved, since Better Auth
 * would then refuse a browser on localhost; `archonMcpOAuthPlugin` (./instance) gives it the issuer.
 */
export function forMcpOAuth(request: Request, oauth: McpOAuth, path: string): Request {
  if (oauth.kind === 'off') return request;
  // `/mcp` never reaches Better Auth; only the discovery documents and provider paths move.
  if (!isMcpLoginFreePath(path) || isMcpPath(path)) return request;
  const url = new URL(request.url);
  // An absolute path keeps only the issuer's origin, which resolveMcpOAuth makes the public one.
  return new Request(new URL(url.pathname + url.search, oauth.issuer).href, request);
}

/**
 * The `WWW-Authenticate` value for an unauthenticated `/mcp` call: RFC 9728's
 * `resource_metadata` pointer plus the scope to ask for. The plugin owns the format. The scope is
 * the read baseline, the least a client needs to use `/mcp` at all; a call that needs more gets
 * its own 403 `insufficient_scope` challenge (step-up).
 */
export function mcpOAuthChallenge(request: Request, oauth: McpOAuthOn): string {
  const challenge = createResourceServerChallenge(
    new APIError('UNAUTHORIZED', { message: 'MCP sign-in required' }),
    oauth.resource,
    { challengeScopes: [mcpScopeFor(true)], request }
  );
  const value = challenge && new Headers(challenge.headers).get('WWW-Authenticate');
  // A 401 always yields a challenge; a missing one is a plugin contract break, not a state.
  if (!value) throw new Error('createResourceServerChallenge returned no WWW-Authenticate');
  return value;
}

/**
 * Discovery fields the provider writes that Archon does not offer (see the record above).
 * Removed from both documents, so the metadata advertises only what this install tests.
 */
export const MCP_OAUTH_WITHHELD_METADATA = [
  'dpop_signing_alg_values_supported',
  'backchannel_logout_supported',
  'backchannel_logout_session_supported',
] as const;

/** A discovery document from the provider, without `MCP_OAUTH_WITHHELD_METADATA`. */
export async function withoutWithheldMetadata(response: Response): Promise<Response> {
  // HEAD and refusals carry no document to edit.
  if (response.status !== 200 || !response.body) return response;
  const document = (await response.json()) as Record<string, unknown>;
  for (const key of MCP_OAUTH_WITHHELD_METADATA) delete document[key];
  const headers = new Headers(response.headers);
  headers.delete('Content-Length');
  return new Response(JSON.stringify(document), { status: 200, headers });
}

/**
 * A provider response as an OAuth client reads it: Better Auth's rate-limit refusal (429 with
 * `{message}` and `X-Retry-After`) becomes OAuth's error shape, `temporarily_unavailable` with
 * the standard `Retry-After`, the code OAuth registers for "try again later". Any other response
 * passes through.
 */
export function asOAuthRateLimit(response: Response): Response {
  const retryAfter = response.headers.get('X-Retry-After');
  if (response.status !== 429 || retryAfter === null) return response;
  return new Response(
    JSON.stringify({
      error: 'temporarily_unavailable',
      error_description: `Too many requests from this address. Try again in ${retryAfter} seconds.`,
    }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Retry-After': retryAfter,
      },
    }
  );
}
