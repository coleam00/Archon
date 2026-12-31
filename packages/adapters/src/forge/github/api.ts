/** The GitHub REST boundary shared by this plugin's read and write operations. */

import { z } from 'zod';
import type { ForgeError, ForgeRequest, ForgeResponse } from '@archon/forge/operations';
import { parseRemoteUrl, type RepoRef } from '@archon/forge';
import { parseGitHubHost, resolveGitHubHost, type GitHubHost } from '@archon/git';

export const githubRemoteAliases: ReadonlyMap<string, string> = new Map([
  ['ssh.github.com', 'github.com'],
  ['ssh.github.com:443', 'github.com'],
]);

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The wait between repeated reads; tests replace it so they do not sleep. */
export type Sleep = (ms: number) => Promise<unknown>;

export class GitHubError extends Error {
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
  }
}

export function repositoryPath(path: string): { owner: string; repo: string } | null {
  const parts = path.replace(/^\/+|\/+$/g, '').split('/');
  if (parts.length !== 2) return null;
  const owner = parts[0];
  const repo = parts[1].endsWith('.git') ? parts[1].slice(0, -4) : parts[1];
  if ([owner, repo].some(part => part === '' || part === '.' || part === '..')) return null;
  return { owner, repo };
}

/** The owner and name GraphQL addresses a repository by; an unparseable path is refused. */
export function githubRepository(repo: RepoRef): { owner: string; repo: string } {
  const parsed = repositoryPath(repo.path);
  if (!parsed) {
    throw new GitHubError(
      { kind: 'invalid_request', message: `Invalid GitHub repository path: ${repo.path}` },
      true
    );
  }
  return parsed;
}

function githubHost(host: string): GitHubHost {
  const github = parseGitHubHost(`https://${host}`);
  if (!github) {
    throw new GitHubError(
      { kind: 'invalid_request', message: `Invalid GitHub host: ${host}` },
      true
    );
  }
  const configured = resolveGitHubHost();
  const protocol = new URL(configured.webUrl).protocol;
  const requested = parseGitHubHost(`${protocol}//${host}`);
  return configured.host === requested?.host ? configured : github;
}

/** The REST and GraphQL roots and encoded `owner/repo` segment for one qualified repository. */
export function location(repo: RepoRef): { root: string; graphql: string; path: string } {
  const parsed = githubRepository(repo);
  const github = githubHost(repo.host);
  return {
    root: github.apiBaseUrl,
    graphql: github.graphqlUrl,
    path: `${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
  };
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

// REST `permissions` describe the role of the token's user on the repository; absent for some
// tokens, in which case the write answers for the permission.
const repositorySchema = z.object({
  html_url: z.url(),
  permissions: z.object({ push: z.boolean() }).optional(),
});

const viewerPermissionSchema = z.object({
  repository: z.object({ viewerPermission: z.string().nullable() }).nullable(),
});

/**
 * The repository as the token sees it. `pushes` is false only when GitHub says the token's user
 * cannot push, which matters before a write GitHub would otherwise accept and quietly cut down.
 * It is undefined when GitHub gives no user role for the token and the write answers instead.
 *
 * A GitHub App installation token has no user: REST reports every `permissions` flag false for
 * it, and GraphQL `viewerPermission` is documented null when authenticated as a GitHub App. The
 * App's own granted permissions then decide the write, so a REST `push: false` is confirmed
 * against `viewerPermission` before it refuses.
 */
export async function readRepository(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef
): Promise<{ html_url: string; pushes: boolean | undefined }> {
  const { root, path } = location(repo);
  const { html_url, permissions } = repositorySchema.parse(
    await githubRequest(fetchImpl, token, `${root}/repos/${path}`)
  );
  if (permissions?.push !== false) return { html_url, pushes: permissions?.push };
  const { owner, repo: name } = githubRepository(repo);
  const viewer = viewerPermissionSchema.parse(
    await githubGraphql(
      fetchImpl,
      token,
      repo,
      'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){viewerPermission}}',
      { owner, name }
    )
  ).repository;
  return { html_url, pushes: viewer?.viewerPermission === null ? undefined : false };
}

const repositoryNameSchema = z.object({ full_name: z.string().min(1) });

/**
 * The `owner/repo` GitHub gives the repository now. GitHub redirects the old address of a
 * renamed or transferred repository and `fetch` follows it, so this can differ from the path
 * asked for, also in letter case alone.
 */
export async function currentRepositoryPath(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef
): Promise<string> {
  const { root, path } = location(repo);
  return repositoryNameSchema.parse(await githubRequest(fetchImpl, token, `${root}/repos/${path}`))
    .full_name;
}

export async function handleGithubRepoIdentity(
  request: Extract<ForgeRequest, { op: 'repo.identity' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { operationId, op, repo } = request;
  const current_path = await currentRepositoryPath(fetchImpl, token, repo);
  return { operationId, ok: true, result: { op, value: { repo, current_path } } };
}

export async function githubPages<T>(
  fetchImpl: Fetch,
  token: string,
  baseUrl: string,
  readPage: (value: unknown) => readonly T[]
): Promise<T[]> {
  const values: T[] = [];
  for (let page = 1; ; page++) {
    const separator = baseUrl.includes('?') ? '&' : '?';
    const rows = readPage(
      await githubRequest(
        fetchImpl,
        token,
        `${baseUrl}${separator}per_page=100&page=${String(page)}`
      )
    );
    values.push(...rows);
    if (rows.length < 100) return values;
  }
}

const graphqlDocumentSchema = z.object({
  data: z.unknown().optional(),
  errors: z
    .array(
      z.object({
        message: z.string(),
        type: z.string().optional(),
        // The response field the error belongs to, by alias when the query gave one.
        path: z.array(z.union([z.string(), z.number()])).optional(),
      })
    )
    .optional(),
});
export type GithubGraphqlError = NonNullable<
  z.infer<typeof graphqlDocumentSchema>['errors']
>[number];

/**
 * One GraphQL call, answered with its data and its errors. GitHub answers 200 with an
 * `errors` document for a query or mutation it rejects, so a caller reads the errors
 * rather than trusting the status.
 */
export async function githubGraphqlDocument(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  query: string,
  variables: Record<string, unknown>
): Promise<{ data: unknown; errors: readonly GithubGraphqlError[] }> {
  const { graphql } = location(repo);
  const raw = await githubRequest(fetchImpl, token, graphql, {
    method: 'POST',
    body: JSON.stringify({ query, variables }),
  });
  const parsed = graphqlDocumentSchema.parse(raw);
  return { data: parsed.data, errors: parsed.errors ?? [] };
}

export function githubGraphqlRefusal(errors: readonly GithubGraphqlError[]): GitHubError {
  const types = new Set(errors.map(error => error.type));
  return new GitHubError(
    {
      kind: types.has('RATE_LIMITED')
        ? 'rate_limited'
        : types.has('NOT_FOUND')
          ? 'not_found'
          : types.has('FORBIDDEN') || types.has('INSUFFICIENT_SCOPES')
            ? 'authorization'
            : 'forge_error',
      message: `GitHub GraphQL refused the request: ${errors[0]?.message ?? 'unknown error'}`,
    },
    true
  );
}

/** One GraphQL call that any error refuses; a write is acknowledged only once there is none. */
export async function githubGraphql(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  query: string,
  variables: Record<string, unknown>,
  acknowledge?: () => void
): Promise<unknown> {
  const { data, errors } = await githubGraphqlDocument(fetchImpl, token, repo, query, variables);
  if (errors.length > 0) throw githubGraphqlRefusal(errors);
  acknowledge?.();
  return data;
}

function parseUrlRemote(value: string): RepoRef | null {
  let parsed: ReturnType<typeof parseRemoteUrl>;
  try {
    parsed = parseRemoteUrl(value);
  } catch (cause) {
    throw new GitHubError(
      { kind: 'invalid_request', message: 'GitHub remote is not a valid URL' },
      true,
      { cause }
    );
  }
  const { url, host, pathname } = parsed;
  const ssh = ['ssh:', 'git+ssh:', 'ssh+git:'].includes(url.protocol);
  if (!ssh && !['http:', 'https:'].includes(url.protocol)) return null;
  if (url.password !== '' || (!ssh && url.username !== '')) {
    throw new GitHubError(
      { kind: 'invalid_request', message: 'GitHub remote must not contain credentials' },
      true
    );
  }
  if (value.includes('?') || value.includes('#')) {
    throw new GitHubError(
      {
        kind: 'invalid_request',
        message: 'GitHub remote must not contain a query or fragment',
      },
      true
    );
  }
  const decodedPath = decodeURIComponent(pathname);
  const repository =
    (ssh || !decodedPath.includes('\\')) &&
    repositoryPath(decodedPath) &&
    repositoryPath(decodeURIComponent(url.pathname));
  if (!repository) return null;
  return {
    host: githubRemoteAliases.get(host) ?? host,
    path: `${repository.owner}/${repository.repo}`,
  };
}

export function parseRemote(remote: string | null): RepoRef | null {
  if (!remote?.trim()) return null;
  const value = remote.trim();
  if (value.includes('://')) return parseUrlRemote(value);
  const match = /^(?:[^@/:\s]+@)?(\[[^\]/\s]+\]|[^[/:\s]+):(.+)$/.exec(value);
  if (!match) return null;
  const repository = repositoryPath(match[2]);
  if (!repository) return null;
  const host = match[1].toLowerCase();
  return {
    host: githubRemoteAliases.get(host) ?? host,
    path: `${repository.owner}/${repository.repo}`,
  };
}

/**
 * GitHub's web URL of an issue or a pull request: `<repository>/issues/<n>` or
 * `<repository>/pull/<n>`. A query or fragment, such as a link to one comment, is
 * ignored; any other URL is not a subject.
 */
export function parseSubjectUrl(
  value: string | null
): { repo: RepoRef; subject: { kind: 'issue' | 'pr'; number: number } } | null {
  const trimmed = value?.trim().replace(/[?#].*$/, '') ?? '';
  const match = /^(https?:\/\/.+)\/(issues|pull)\/([1-9]\d*)\/?$/.exec(trimmed);
  if (!match) return null;
  const repo = parseUrlRemote(match[1]);
  if (!repo) return null;
  return {
    repo,
    subject: { kind: match[2] === 'pull' ? 'pr' : 'issue', number: Number(match[3]) },
  };
}

/** Translate a thrown cause into the wire error a caller can act on. */
export function githubErrorDetail(cause: unknown): ForgeError {
  if (cause instanceof GitHubError) return cause.detail;
  if (cause instanceof z.ZodError) {
    return {
      kind: 'forge_error',
      message: `GitHub API response did not match its documented shape: ${cause.issues[0]?.message ?? 'invalid response'}`,
    };
  }
  return {
    kind: 'forge_error',
    message: cause instanceof Error ? cause.message : String(cause),
  };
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
