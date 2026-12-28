/**
 * What the server log says when a hosted MCP client is refused at registration or authorization,
 * or its metadata document cannot be fetched. Better Auth's plugins and `archonMcpOAuthPlugin`
 * decide every refusal and answer the client; nothing here changes an answer.
 *
 * Fields are picked one by one, never a whole URL, body or header set: `Location` carries the
 * client's `state` and a signed query, an authorized redirect carries the code, and a successful
 * registration carries the client secret. Anonymous callers can cause these lines, so every value
 * they can influence is cut to `MAX_LOGGED_LENGTH`.
 */
import type { ClientMetadataResourceFetch } from '@better-auth/oauth-provider';
import { createLogger } from '@archon/paths';
import { CLIENT_ADDRESS_HEADER } from './client-address';
import type { ClientAdmissionEndpoint } from './mcp-oauth';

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
  endpoint: ClientAdmissionEndpoint,
  request: Request,
  answer: (request: Request) => Promise<Response>
): Promise<Response> {
  const copy = request.method === 'POST' ? request.clone() : undefined;
  const response = await answer(request);
  const refusal = await readRefusal(endpoint, response);
  if (refusal) {
    // The rate limit and the media-type check answer before the body is read. Waiting for that
    // body here would hold their refusal back for as long as the client takes to send it.
    const body = copy && request.bodyUsed ? await copy.text() : '';
    log.warn(
      {
        endpoint,
        ...(endpoint === 'authorize'
          ? { clientId: loggable(authorizeParams(request, body).get('client_id')) }
          : {
              // A refused registration has no client id yet.
              clientName: loggable(jsonFields(body).client_name),
              clientAddress: loggable(request.headers.get(CLIENT_ADDRESS_HEADER)),
            }),
        status: response.status,
        error: loggable(refusal.error),
        description: loggable(refusal.description),
      },
      'mcp_oauth.client_refused'
    );
  }
  return response;
}

function authorizeParams(request: Request, body: string): URLSearchParams {
  return request.method === 'POST' ? new URLSearchParams(body) : new URL(request.url).searchParams;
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
  endpoint: ClientAdmissionEndpoint,
  response: Response
): Promise<Refusal | null> {
  const location = response.headers.get('Location');
  if (location !== null) return redirectRefusal(location);
  if (response.status >= 400 && response.status < 500) {
    const body = jsonFields(await response.clone().text());
    // Better Auth's own refusals (malformed JSON, media type, origin) say `code` and `message`.
    return { error: body.error ?? body.code, description: body.error_description ?? body.message };
  }
  if (endpoint === 'authorize' && response.status === 200) {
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
