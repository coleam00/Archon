/**
 * The one GitHub HTTP client: the App authentication beside it, the GitHub adapter and the GitHub
 * forge plugin send every REST and GraphQL call through it. It lives here because core cannot
 * import the adapters, and `@archon/forge` is every platform's contract.
 *
 * The plugin's executable bundles this file, so it imports nothing else of core.
 *
 * An error never holds the request, so no token and no signed App assertion reaches a log.
 */
import { z } from 'zod';
import type { ForgeError } from '@archon/forge/operations';

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class GitHubError extends Error {
  /** GitHub's HTTP status; absent when no answer came. A field, because a logged error keeps it. */
  readonly status: number | undefined;

  constructor(
    readonly detail: ForgeError,
    /**
     * Whether GitHub decided against the request rather than losing it. A 4xx is
     * GitHub's own answer, so nothing was written; anything else leaves a
     * submitted write's fate unknown.
     */
    readonly definitiveRefusal = false,
    options?: ErrorOptions
  ) {
    super(detail.message, options);
    this.status = detail.status;
  }
}

/** One authenticated GitHub call, answered with any status or lost in transit. */
export async function githubSend(
  fetchImpl: Fetch,
  token: string,
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  try {
    return await fetchImpl(url, {
      ...init,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'archon-forge-github',
      },
    });
  } catch (cause) {
    throw new GitHubError({ kind: 'unavailable', message: 'GitHub API request failed' }, false, {
      cause,
    });
  }
}

/**
 * One GitHub API call.
 *
 * `acknowledge` runs once GitHub has answered with a success status, which is the
 * moment a write stops being merely submitted and becomes one whose effect must
 * be verified rather than guessed at.
 */
export async function githubRequest(
  fetchImpl: Fetch,
  token: string,
  url: string,
  init: RequestInit = {},
  acknowledge?: () => void,
  responseMode: 'json' | 'empty' = 'json'
): Promise<unknown> {
  const response = await githubSend(fetchImpl, token, url, init);
  if (!response.ok) {
    throw githubResponseError(response);
  }
  acknowledge?.();
  if (responseMode === 'empty') return undefined;
  try {
    return await response.json();
  } catch (cause) {
    throw new GitHubError(
      { kind: 'forge_error', message: 'GitHub API returned invalid JSON' },
      false,
      { cause }
    );
  }
}

/**
 * GitHub answers a rate limit with 429, or with 403 carrying `retry-after` or an
 * exhausted `x-ratelimit-remaining`. A 403 with neither header is an authorization
 * failure as far as its status and headers say. This is the one GitHub rate-limit
 * rule: the forge plugin and comment delivery both read it.
 */
export function rateLimited(
  status: number,
  header: (name: string) => string | null | undefined
): boolean {
  return (
    status === 429 ||
    (status === 403 && (header('retry-after') != null || header('x-ratelimit-remaining') === '0'))
  );
}

/**
 * When a GitHub rate limit ends, as an ISO time, from the response's headers and the time
 * it arrived (`receivedAt`, epoch ms). `retry-after` (whole seconds from now) is used when
 * it parses, because GitHub sends it as the explicit instruction for a secondary limit;
 * otherwise `x-ratelimit-reset` (epoch seconds), the end of the primary quota window.
 * Undefined when neither parses or the time is not after `receivedAt`.
 */
export function rateLimitRetryAt(
  header: (name: string) => string | null | undefined,
  receivedAt: number
): string | undefined {
  const seconds = (name: string): number | undefined => {
    const value = header(name)?.trim();
    return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
  };
  const retryAfter = seconds('retry-after');
  const reset = seconds('x-ratelimit-reset');
  const at =
    retryAfter !== undefined
      ? receivedAt + retryAfter * 1000
      : reset !== undefined
        ? reset * 1000
        : undefined;
  return at !== undefined && at > receivedAt ? new Date(at).toISOString() : undefined;
}

function responseKind(response: Response): ForgeError['kind'] {
  const { status } = response;
  if (rateLimited(status, name => response.headers.get(name))) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  if (status === 404) return 'not_found';
  if (status === 401 || status === 403) return 'authorization';
  if (status === 409 || status === 422) return 'conflict';
  return 'forge_error';
}

/** `receivedAt` is when the response arrived (epoch ms); a rate limit's `retryAt` counts from it. */
export function githubResponseError(response: Response, receivedAt = Date.now()): GitHubError {
  const kind = responseKind(response);
  const retryAt =
    kind === 'rate_limited'
      ? rateLimitRetryAt(name => response.headers.get(name), receivedAt)
      : undefined;
  return new GitHubError(
    {
      kind,
      message: `GitHub API request failed with HTTP ${String(response.status)}`,
      status: response.status,
      ...(retryAt !== undefined ? { retryAt } : {}),
    },
    response.status >= 400 && response.status < 500
  );
}

// What GitHub says about a refusal. `errors` entries are objects, or strings on some endpoints.
const refusalSchema = z.object({
  message: z.string().min(1),
  errors: z.array(z.unknown()).optional(),
  documentation_url: z.string().optional(),
});

/** `githubResponseError` in GitHub's own words, for a caller whose error a person reads. */
export async function githubRefusal(response: Response): Promise<GitHubError> {
  const error = githubResponseError(response);
  const refusal = refusalSchema.safeParse(await response.json().catch(() => undefined));
  if (!refusal.success) return error;
  const { message, errors, documentation_url: docs } = refusal.data;
  const reasons = errors ? `: ${errors.map(reason => JSON.stringify(reason)).join(', ')}` : '';
  return new GitHubError(
    { ...error.detail, message: `${message}${reasons}${docs ? ` - ${docs}` : ''}` },
    error.definitiveRefusal
  );
}
