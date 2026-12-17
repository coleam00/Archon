/**
 * Whether `/mcp` offers OAuth sign-in to hosted MCP clients, and with what issuer, resource
 * and scopes. Better Auth's `mcp()` plugin (which wraps `@better-auth/oauth-provider`) serves
 * the discovery documents and formats the challenge; this module only decides when it is on
 * and fixes the identifiers it publishes, so `buildAuth`, the `/mcp` gate and the well-known
 * mounts all read one answer.
 *
 * What Better Auth 1.7 covers of the MCP 2026-07-28 authorization profile, and what the later
 * parts of issue 7934 owe:
 * - Protected-resource metadata (RFC 9728): `mcp()`. Covered.
 * - Authorization-server metadata (RFC 8414), PKCE S256, `iss` response parameter:
 *   `oauthProvider`. Covered.
 * - CIMD: `@better-auth/cimd` with `metadataProfile: 'mcp-2026-07-28'`. Its fetch transport is
 *   app-supplied, so redirect, private-address and size limits are owed by 7943.
 * - DCR: `/oauth2/register` behind `allowDynamicClientRegistration` (off here). Only client
 *   *secret* expiry exists; client expiry is owed by 7943.
 * - Hashed tokens: opaque tokens are stored hashed, but with `jwt()` on, access tokens bound to
 *   the resource are signed JWTs that are not stored. 7942 decides; `disableJwtPlugin` would
 *   move the issuer to `<origin>/api/auth`, so it is not an option.
 * - Refresh rotation: the provider rotates, but issues a refresh token only to a grant
 *   holding `offline_access`, so `refresh_token` is not advertised yet. 7942 adds the grant
 *   and `offline_access`, and sets `refreshTokenReuseInterval: 0` (`mcp()` allows 30 s of
 *   reuse by default) so reuse fails.
 * - Revocation: `/oauth2/revoke` (RFC 7009). Covered. Grant listing as operator operations is
 *   owed by 7940.
 * - Token verification on `/mcp`: `requireMcpAuth` defaults issuer and resource to the auth
 *   base URL, so 7942 passes both from here.
 * - Scope step-up: the 403 `insufficient_scope` challenge is covered;
 *   `_meta["mcp/www_authenticate"]` is owed by 7944.
 *
 * What the two documents advertise, exactly (mcp-oauth.conformance.test.ts pins the keys):
 * - Protected resource: `resource`, `authorization_servers`, `bearer_methods_supported`
 *   (header), `scopes_supported` (operator:read, operator:write).
 * - Authorization server: `issuer`; `authorization_endpoint`, `token_endpoint`, `jwks_uri`,
 *   `introspection_endpoint` and `revocation_endpoint` under `<public URL>/api/auth`, whatever
 *   host or scheme the request named (`forMcpOAuth`);
 *   `scopes_supported`; `response_types_supported` (code); `response_modes_supported` (query);
 *   `grant_types_supported` (authorization_code); `token_endpoint_auth_methods_supported`
 *   (none, private_key_jwt); the introspection and revocation auth methods and every
 *   `*_auth_signing_alg_values_supported` as the provider sets them;
 *   `code_challenge_methods_supported` (S256); `authorization_response_iss_parameter_supported`.
 * - Withheld: the provider always adds DPoP (`dpop_signing_alg_values_supported`) and, with
 *   `jwt()` on, back-channel logout. Archon neither configures nor tests either, and the
 *   provider has no option to leave them out, so `MCP_OAUTH_WITHHELD_METADATA` strips them
 *   from both documents. A later part that tests one removes it from that list.
 */
import { createResourceServerChallenge } from '@better-auth/oauth-provider';
import { APIError } from 'better-auth/api';
import { publicUrl } from '@archon/paths/public-url';
import { isWebAuthEnabled } from './config';

/** The scopes the token issuer uses for `/mcp`; names fixed with issue 7944 (scope step-up). */
export const MCP_OAUTH_SCOPES = ['operator:read', 'operator:write'] as const;
/** The scope an unauthenticated `/mcp` call is challenged for. */
export const MCP_BASELINE_SCOPE = 'operator:read';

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
 * its host: the issuer is the public base URL and the resource is `<base>/mcp`. Throws what
 * `publicUrl` throws; boot has already refused such a value.
 */
export function resolveMcpOAuth(env: NodeJS.ProcessEnv = process.env): McpOAuth {
  if (!isWebAuthEnabled(env)) return { kind: 'off', reason: 'no_web_login' };
  const url = publicUrl(env);
  if (!url) return { kind: 'off', reason: 'no_public_url' };
  // Behind a base path the proxy strips the prefix, so Better Auth's endpoint URLs
  // (`<origin>/api/auth/oauth2/...`) and the RFC 8414 / 9728 well-known URLs at the origin
  // root would not reach this server. Advertising them would promise what it cannot honour.
  if (url.base !== url.origin) return { kind: 'off', reason: 'public_url_has_path' };
  return { kind: 'on', issuer: url.base, resource: `${url.base}/mcp` };
}

/** The OAuth provider's paths under Better Auth's `/api/auth`: its endpoints and `jwt()`'s JWKS. */
const OAUTH_PROVIDER_PATHS = /^\/api\/auth\/(?:oauth2\/|jwks$)/;

/**
 * `request` as Better Auth must see it: an OAuth-provider request (the discovery documents,
 * `/api/auth/oauth2/*`, `/api/auth/jwks`) is moved onto the public origin, any other request
 * is returned as it came. Better Auth derives every endpoint URL, `jwks_uri` and the base its
 * handlers check against from the request, because web login leaves its baseURL unset so a
 * browser on localhost still signs in. Without this, a TLS proxy forwarding plain http, or a
 * client-chosen Host, would put addresses beside the public issuer that do not reach it.
 */
export function forMcpOAuth(request: Request, oauth: McpOAuth, path: string): Request {
  if (oauth.kind === 'off') return request;
  if (!path.startsWith('/.well-known/oauth-') && !OAUTH_PROVIDER_PATHS.test(path)) return request;
  const url = new URL(request.url);
  return new Request(new URL(url.pathname + url.search, oauth.issuer).href, request);
}

/**
 * The `WWW-Authenticate` value for an unauthenticated `/mcp` call: RFC 9728's
 * `resource_metadata` pointer plus the baseline scope. The plugin owns the format.
 */
export function mcpOAuthChallenge(request: Request, oauth: McpOAuthOn): string {
  const challenge = createResourceServerChallenge(
    new APIError('UNAUTHORIZED', { message: 'MCP sign-in required' }),
    oauth.resource,
    { challengeScopes: [MCP_BASELINE_SCOPE], request }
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
