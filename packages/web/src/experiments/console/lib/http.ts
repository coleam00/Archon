import type {
  ApiPath,
  ApiMethod,
  JsonMethod,
  JsonResponse,
  RequestArgs,
  UrlArgs,
} from './api-types';
import { BASE_PATH, withBasePath } from '@/lib/base-path';
import type { components } from '@/lib/api.generated';
/**
 * Tiny HTTP helpers owned by the console. Console skills use this boundary for
 * runtime API calls.
 */

const API_PORT = (import.meta.env.VITE_API_PORT as string | undefined) ?? '3090';

/**
 * SSE base URL. In dev, bypasses Vite proxy by connecting directly to the
 * backend (the proxy buffers SSE). In production, same origin, under the base path.
 */
export const SSE_BASE_URL = import.meta.env.DEV
  ? `http://${window.location.hostname}:${API_PORT}`
  : BASE_PATH;

type ApiErrorBody = components['schemas']['Error'];

/** The API's error shape (`apiError`), or undefined for any other body. */
function apiErrorBody(body: string): ApiErrorBody | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined; // A proxy page, an empty body: the snippet carries it.
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  if (!('error' in parsed) || typeof parsed.error !== 'string') return undefined;
  const detail =
    'detail' in parsed && typeof parsed.detail === 'string' ? parsed.detail : undefined;
  return { error: parsed.error, detail };
}

const SNIPPET_MAX = 200;

/** A failed API request. Build it from the whole response body, so nothing reads a cut-off copy. */
export class HttpError extends Error {
  readonly status: number;
  readonly path: string;
  /** The body capped at 200 characters plus `...`: the plain-text fallback for a body that is
   *  not the API's error shape. */
  readonly bodySnippet: string;
  /** The API error's full `error` message; undefined when the body is not the API's error shape. */
  readonly serverError: string | undefined;
  /** The API error's full optional `detail`. */
  readonly serverDetail: string | undefined;
  constructor(status: number, path: string, body: string) {
    const bodySnippet = body.length > SNIPPET_MAX ? `${body.slice(0, SNIPPET_MAX)}...` : body;
    super(`API error ${status.toString()} (${path}): ${bodySnippet}`);
    this.name = 'HttpError';
    this.status = status;
    this.path = path;
    this.bodySnippet = bodySnippet;
    const apiError = apiErrorBody(body);
    this.serverError = apiError?.error;
    this.serverDetail = apiError?.detail;
  }
}

/** Turn a failed response from `url` into an `HttpError`. Every console request fails through here. */
export async function failedResponse(res: Response, url: string): Promise<HttpError> {
  const body = await res.text().catch(() => '');
  return new HttpError(res.status, new URL(url, window.location.origin).pathname, body);
}

/** The server's own message from a failed request, with its detail; the snippet otherwise. */
export function serverErrorMessage(err: HttpError): string {
  if (err.serverError) {
    return err.serverDetail ? `${err.serverError}: ${err.serverDetail}` : err.serverError;
  }
  return err.bodySnippet || `Request failed (${String(err.status)})`;
}

/** Best-effort human detail from a thrown error (the server message for an HttpError). */
export function errorDetail(e: unknown): string {
  if (e instanceof HttpError) return serverErrorMessage(e);
  if (e instanceof Error) return e.message;
  return String(e);
}

function mergeHeaders(base: Record<string, string>, extra: HeadersInit | undefined): Headers {
  const headers = new Headers(base);
  new Headers(extra).forEach((value, key) => headers.set(key, value));
  return headers;
}

function serializeUrl(
  path: string,
  options: { params?: object; query?: object } | undefined
): string {
  let url = withBasePath(path);
  for (const [key, value] of Object.entries(options?.params ?? {})) {
    url = url.replace(`{${key}}`, encodeURIComponent(String(value)));
  }
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(options?.query ?? {})) {
    if (value !== undefined) query.set(key, String(value));
  }
  return query.size > 0 ? `${url}?${query.toString()}` : url;
}

export function buildApiUrl<const P extends ApiPath, const M extends ApiMethod<NoInfer<P>>>(
  path: P,
  _method: M,
  ...args: UrlArgs<NoInfer<P>, NoInfer<M>>
): string {
  return serializeUrl(path, args[0]);
}

export async function requestJson<const P extends ApiPath, const M extends JsonMethod<NoInfer<P>>>(
  route: P,
  method: M,
  ...args: RequestArgs<NoInfer<P>, NoInfer<M>>
): Promise<JsonResponse<P, M>> {
  const options = args[0];
  const url = serializeUrl(route, options);
  const needsJson = options?.body !== undefined && !(options.body instanceof FormData);
  const headers = mergeHeaders(
    needsJson ? { 'Content-Type': 'application/json' } : {},
    options?.headers
  );
  const res = await fetch(url, {
    credentials: 'same-origin',
    method: method.toUpperCase(),
    signal: options?.signal,
    body: needsJson
      ? JSON.stringify(options?.body)
      : options?.body instanceof FormData
        ? options.body
        : undefined,
    headers,
  });
  if (!res.ok) throw await failedResponse(res, url);
  return res.json() as Promise<JsonResponse<P, M>>;
}
