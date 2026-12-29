/**
 * What the server log says when a hosted MCP client is refused at registration, authorization,
 * login (a sign-in or sign-up that resumes an authorization), consent or the token endpoint, or
 * its metadata document cannot be fetched. Better Auth's plugins and `archonMcpOAuthPlugin`
 * decide every refusal and answer the client; nothing here changes an answer.
 *
 * Fields are picked one by one, never a whole URL, body or header set: these requests and answers
 * carry codes, PKCE verifiers, tokens, client secrets and assertions, passwords, cookies, and the
 * signed query with the client's `state`. Anonymous callers can cause these lines, so every value
 * they can influence is cut to `MAX_LOGGED_LENGTH`.
 */
import type { ClientMetadataResourceFetch } from '@better-auth/oauth-provider';
import { createLogger } from '@archon/paths';
import { decodeBasicCredentials } from 'better-auth/oauth2';
import { CLIENT_ADDRESS_HEADER } from './client-address';
import type { OAuthClientEndpoint } from './mcp-oauth';

const log = createLogger('web-auth');

const MAX_LOGGED_LENGTH = 300;

/** `value` cut to the logged length; undefined, which the logger leaves out, when not a string. */
function loggable(value: unknown): string | undefined {
  return typeof value === 'string' ? value.slice(0, MAX_LOGGED_LENGTH) : undefined;
}

/**
 * `transport`, logging why a fetch failed: the CIMD plugin replaces that error with one generic
 * description. The same error object is rethrown, because the plugin classifies it. The field is
 * `url`, not a client id: the plugin also fetches a client's `jwks_uri` this way.
 */
export function withLoggedFetchFailure(
  transport: ClientMetadataResourceFetch
): ClientMetadataResourceFetch {
  return async (input, init) => {
    try {
      return await transport(input, init);
    } catch (error) {
      log.warn(
        {
          url: loggable(input instanceof Request ? input.url : String(input)),
          // A DNS refusal has only a message; a failed multi-address connect may have only a code.
          reason: loggable(error instanceof Error ? error.message : String(error)),
          code: loggable((error as { code?: unknown } | null)?.code),
        },
        'mcp_oauth.client_metadata_fetch_failed'
      );
      throw error;
    }
  };
}

/** Answers `request` with `answer`, logging one line when that refuses the client. */
export async function withLoggedRefusal(
  endpoint: OAuthClientEndpoint,
  request: Request,
  answer: (request: Request) => Promise<Response>
): Promise<Response> {
  const copy = request.method === 'POST' ? request.clone() : undefined;
  const response = await answer(request);
  const refusal = await readRefusal(endpoint, response);
  if (!refusal) return response;
  // The rate limit (429) and the media-type check (415) answer before the body is read. Waiting
  // for that body here would hold their refusal back for as long as the client takes to send it.
  // `request.bodyUsed` cannot tell: Better Auth reads some endpoints' bodies from its own clone.
  const bodyUnread = response.status === 429 || response.status === 415;
  const fields = requestFields(request, copy && !bodyUnread ? await copy.text() : '');
  // Without an authorization to resume this is a plain sign-in, whose answer can repeat the
  // caller's own `callbackURL`, `error` parameter included.
  if (endpoint === 'login' && !fields.oauth_query) return response;
  // The person pressed Deny. The provider's `access_denied` does not say so by itself: it uses
  // that error for refusals too.
  if (endpoint === 'consent' && response.status === 200 && fields.accept === false) return response;
  log.warn(
    {
      endpoint,
      ...(endpoint === 'register'
        ? {
            // A refused registration has no client id yet.
            clientName: loggable(fields.client_name),
            clientAddress: loggable(request.headers.get(CLIENT_ADDRESS_HEADER)),
          }
        : { clientId: loggable(requestedClientId(endpoint, request, fields)) }),
      status: response.status,
      error: loggable(refusal.error),
      description: loggable(refusal.description),
    },
    'mcp_oauth.client_refused'
  );
  return response;
}

/** What `request` sent: its query, or for a POST the form or JSON fields of `body`. */
function requestFields(request: Request, body: string): Record<string, unknown> {
  if (request.method !== 'POST') return Object.fromEntries(new URL(request.url).searchParams);
  const contentType = request.headers.get('Content-Type')?.toLowerCase() ?? '';
  return contentType.includes('application/x-www-form-urlencoded')
    ? Object.fromEntries(new URLSearchParams(body))
    : jsonFields(body);
}

/** The client id the request names, unverified: a refused request may name any. */
function requestedClientId(
  endpoint: Exclude<OAuthClientEndpoint, 'register'>,
  request: Request,
  fields: Record<string, unknown>
): unknown {
  switch (endpoint) {
    case 'authorize':
      return fields.client_id;
    case 'login':
    case 'consent':
      return typeof fields.oauth_query === 'string'
        ? new URLSearchParams(fields.oauth_query).get('client_id')
        : undefined;
    case 'token':
      return (
        basicClientId(request.headers.get('Authorization')) ??
        fields.client_id ??
        assertedClientId(fields.client_assertion)
      );
  }
}

/** The client id in a Basic `Authorization` header; undefined for any other or a malformed one. */
function basicClientId(authorization: string | null): string | undefined {
  if (authorization === null) return undefined;
  try {
    return decodeBasicCredentials(authorization).clientId;
  } catch {
    // The provider refuses a malformed header itself, and that refusal is what is being logged.
    return undefined;
  }
}

/**
 * The client id a JWT client assertion claims, read as the provider reads it: `sub`, else `iss`.
 * A `private_key_jwt` client need not send `client_id` beside it. Undefined for a malformed one.
 */
function assertedClientId(assertion: unknown): unknown {
  if (typeof assertion !== 'string') return undefined;
  const claims = jsonFields(Buffer.from(assertion.split('.')[1] ?? '', 'base64url').toString());
  return claims.sub ?? claims.iss;
}

interface Refusal {
  error?: unknown;
  description?: unknown;
}

/**
 * The refusal `response` carries, or null. The provider refuses with a 4xx, with a redirect, or,
 * for a caller that asked for JSON, with a 200 `{redirect, url}`. A 5xx is not a refusal, and
 * Better Auth reports it itself.
 */
async function readRefusal(
  endpoint: OAuthClientEndpoint,
  response: Response
): Promise<Refusal | null> {
  const { status } = response;
  // Only a 3xx's `Location` counts: a 200 sign-in sets it to the caller's `callbackURL`.
  if (status >= 300 && status < 400) return redirectRefusal(response.headers.get('Location') ?? '');
  if (status >= 400 && status < 500) {
    const body = jsonFields(await response.clone().text());
    // Better Auth's own refusals (malformed JSON, media type, origin) say `code` and `message`.
    // At login those are the person's failed sign-in; the provider's refusals say `error`.
    if (endpoint === 'login' && body.error === undefined) return null;
    return { error: body.error ?? body.code, description: body.error_description ?? body.message };
  }
  if (status === 200) {
    const { url } = jsonFields(await response.clone().text());
    return typeof url === 'string' ? redirectRefusal(url) : null;
  }
  return null;
}

/**
 * The error in a redirect to the provider's error page or to the client. Both are absolute. The
 * login and consent redirects are relative and repeat every parameter the caller sent, so an
 * `error` there is the caller's, not a refusal.
 */
function redirectRefusal(target: string): Refusal | null {
  if (!URL.canParse(target)) return null;
  const { searchParams, hash } = new URL(target);
  // `response_mode=fragment` puts the error in the fragment.
  const params = searchParams.has('error') ? searchParams : new URLSearchParams(hash.slice(1));
  if (!params.has('error')) return null;
  return { error: params.get('error'), description: params.get('error_description') };
}

/** The fields of a JSON object; none when `text` is not one, which is itself a refused request. */
function jsonFields(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? { ...value } : {};
  } catch {
    return {};
  }
}
