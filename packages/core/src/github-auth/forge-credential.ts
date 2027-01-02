/** The GitHub App as a credential of forge calls a host makes outside a run. */
import { tellOperator } from '@archon/paths/operator-warning';
import { parseGitHubHost, resolveGitHubHost } from '@archon/git';
import { createLogger } from '@archon/paths';
import type { GitHubAppForHost } from '@archon/forge/dispatch';
import type { ForgeError, ForgeResponse } from '@archon/forge/operations';
import { AppNotInstalledError } from './errors';
import { GitHubError } from './github-client';
import type { IGitHubAppAuthProvider } from './types';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('github-auth');
  return cachedLog;
}

/** A forge call GitHub answered with 401, as the provider's 401 handling takes it. */
class UnauthorizedCall extends GitHubError {
  constructor(
    readonly response: ForgeResponse,
    detail: ForgeError
  ) {
    super(detail, true);
  }
}

/** Throws a 401 that is safe to repeat. A write that may have applied something is not. */
function throwUnauthorized(response: ForgeResponse): void {
  if (response.ok || response.error.status !== 401) return;
  if (response.mutation && response.mutation.outcome !== 'refused') return;
  throw new UnauthorizedCall(response, response.error);
}

/** Why no token could be had. An unexpected cause is only logged and told, which mask it. */
function tokenFailure(error: unknown, path: string): ForgeError {
  if (error instanceof GitHubError) return error.detail;
  getLog().error({ err: error, repository: path }, 'github_auth.forge_token_failed');
  tellOperator(
    `No installation token for ${path}: ${error instanceof Error ? error.message : String(error)}`
  );
  return {
    kind: 'process_failed',
    message:
      'could not get an installation token; a server logs the cause, a command prints it as a warning',
  };
}

/**
 * The App `provider` gives, for the one GitHub host it is configured for. Each call runs on the
 * repository's own token through `withRepositoryToken`, which renews it and handles its 401s.
 */
export function githubAppForgeCredential(
  provider: () => IGitHubAppAuthProvider | null
): GitHubAppForHost {
  return host => {
    const app = provider();
    if (!app || parseGitHubHost(`https://${host}`)?.host !== resolveGitHubHost().host)
      return undefined;
    return {
      source: `GitHub App ${app.slug}`,
      withToken: async ({ path }, call) => {
        const [owner, repo, ...rest] = path.split('/');
        if (!owner || !repo || rest.length > 0)
          return {
            error: { kind: 'invalid_request', message: `${path} is not a GitHub owner/repo` },
          };
        try {
          const response = await app.withRepositoryToken(owner, repo, async token => {
            const answer = await call(token);
            throwUnauthorized(answer);
            return answer;
          });
          return { response };
        } catch (error) {
          if (error instanceof UnauthorizedCall) return { response: error.response };
          // Not `no_credential`: its next step is a `gh` login, which is not what is missing.
          if (error instanceof AppNotInstalledError)
            return {
              error: { kind: 'authorization', message: error.message },
              appNotInstalled: true,
            };
          return { error: tokenFailure(error, path) };
        }
      },
    };
  };
}
