import { type OpenAPIHono, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { IGitHubAppAuthProvider } from '@archon/core';
import type { GitHubHost } from '@archon/git';
import { OutsideTokenReachError } from '@archon/core/github-auth/errors';
import {
  type GitHubTokenProject,
  ENGINE_GIT_CREDENTIAL_HOLDER,
  GIT_CREDENTIAL_ENV_KEY,
  GIT_CREDENTIAL_HASH_METADATA_KEY,
  formatGitCredential,
  gitCredentialMatches,
  hashGitCredentialSecret,
  newGitCredential,
  parseGitCredential,
} from '@archon/workflows/run-git-credential-binding';
import { parseGitCredentialPath } from './github-auth-bootstrap';
import { getLog } from './server-log';

// Request schema for /internal/git-credential: the protocol/host/path git asks about, plus
// the caller's credential. Inline declaration because the endpoint is a one-off internal
// surface (not part of the OpenAPI-published API), so it doesn't belong in routes/schemas/.
const gitCredentialRequestSchema = z.object({
  protocol: z.string(),
  host: z.string(),
  path: z.string().optional(),
  credential: z.string().optional(),
});

/** What the endpoint needs to know about a run that presents a credential. */
export interface GitCredentialRun {
  status: string;
  metadata: Record<string, unknown>;
  /** The run's GitHub project (`githubAppProject`), or null when it has none. */
  project: GitHubTokenProject | null;
}

export interface GitCredentialRouteDeps {
  /** The configured GitHub host; tokens go only there. */
  host: GitHubHost;
  tokens: Pick<IGitHubAppAuthProvider, 'getProjectToken'>;
  /** The run with this id, or null when there is none. */
  readRun(runId: string): Promise<GitCredentialRun | null>;
}

const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A run may use its credential only while it runs. Its hash is written only then, so a run
 * back in `pending` on its way to a resume still holds the previous attempt's hash, which
 * must not keep serving that attempt's leftover processes.
 */
const CREDENTIAL_RUN_STATUSES = new Set(['running']);

/**
 * Give the server's own git (worktree sync, cleanup, readiness) a credential for the
 * endpoint: new at each start, its hash kept only in memory, its value published in this
 * process's environment like `ARCHON_PORT`. Processes the server starts inherit it; a
 * run replaces it with its own (`run-credential-env.ts`). Returns the hash to verify.
 */
export function publishEngineGitCredential(): string {
  const credential = newGitCredential(ENGINE_GIT_CREDENTIAL_HOLDER);
  process.env[GIT_CREDENTIAL_ENV_KEY] = formatGitCredential(credential);
  return hashGitCredentialSecret(credential.secret);
}

/**
 * Internal endpoint: git credential helper.
 *
 * Hands out installation tokens only to a caller that presents a credential (see
 * `run-git-credential-binding.ts`), and only for a repository that caller's project reaches:
 * the engine reaches the requested repository's own project, a run its project's (a
 * repository project's own repository and listed reach, a folder project's listed reach),
 * and a run's credential stops working when the run ends. This binds requests, it does not
 * isolate same-user processes.
 *
 * SECURITY: MUST be exposed on 127.0.0.1 only — the reverse proxy in front of Archon must
 * NOT forward `/internal/*`. assertInternalEndpointBind (index.ts) refuses to start the
 * server (fatal error) when the operator binds to a non-loopback host with App
 * credentials configured, unless ARCHON_ALLOW_INTERNAL_ON_PUBLIC_BIND=1.
 */
type GitHubRepository = { owner: string; repo: string };

/**
 * The project whose token reach a credential's holder has, or why it has none: the engine
 * reaches the requested repository's own project, a run its own project while it is pending
 *
 */
async function credentialProject(
  credential: ReturnType<typeof parseGitCredential>,
  requested: GitHubRepository,
  deps: GitCredentialRouteDeps,
  engineCredentialHash: string
): Promise<{ project: GitHubTokenProject } | { refused: string }> {
  if (!credential) return { refused: 'no_credential' };
  if (credential.holder === ENGINE_GIT_CREDENTIAL_HOLDER)
    return gitCredentialMatches(credential.secret, engineCredentialHash)
      ? { project: { kind: 'repository', ...requested } }
      : { refused: 'wrong_secret' };
  // Run ids are UUIDs; anything else names no run and must not reach a uuid column.
  if (!RUN_ID_PATTERN.test(credential.holder)) return { refused: 'unknown_run' };
  const run = await deps.readRun(credential.holder);
  const hash = run?.metadata[GIT_CREDENTIAL_HASH_METADATA_KEY];
  if (!run || typeof hash !== 'string') return { refused: 'unknown_run' };
  if (!gitCredentialMatches(credential.secret, hash)) return { refused: 'wrong_secret' };
  if (!CREDENTIAL_RUN_STATUSES.has(run.status)) return { refused: 'run_ended' };
  return run.project ? { project: run.project } : { refused: 'no_github_project' };
}

/** Answer 403, logging who asked for what and why; never the credential. */
function refuse(
  c: Context,
  reason: string,
  requested: GitHubRepository,
  holder: string | undefined
): Response {
  // Only a holder Archon could have issued is logged: anything else may be a mistyped secret.
  const named =
    holder === ENGINE_GIT_CREDENTIAL_HOLDER || (holder && RUN_ID_PATTERN.test(holder))
      ? holder
      : undefined;
  getLog().warn(
    { reason, holder: named, requested: `${requested.owner}/${requested.repo}` },
    'internal.git_credential_refused'
  );
  return c.json({ error: 'credential refused' }, 403);
}

export function registerGitCredentialRoute(
  app: OpenAPIHono,
  deps: GitCredentialRouteDeps,
  engineCredentialHash: string
): void {
  const { host, tokens } = deps;
  app.post('/internal/git-credential', async c => {
    try {
      const raw = await c.req.json().catch(() => null);
      const parseResult = gitCredentialRequestSchema.safeParse(raw);
      // A token goes only to the configured GitHub host, over its scheme and port.
      if (
        !parseResult.success ||
        `${parseResult.data.protocol}://${parseResult.data.host}`.toLowerCase() !== host.webUrl
      ) {
        return c.json({ error: 'unsupported host' }, 400);
      }
      const requested = parseGitCredentialPath(parseResult.data.path ?? '');
      if (!requested) {
        return c.json({ error: 'unparseable path' }, 400);
      }
      const credential = parseGitCredential(parseResult.data.credential ?? '');
      const holder = await credentialProject(credential, requested, deps, engineCredentialHash);
      if ('refused' in holder) return refuse(c, holder.refused, requested, credential?.holder);
      try {
        return c.json({ token: await tokens.getProjectToken(holder.project, requested) });
      } catch (err) {
        if (err instanceof OutsideTokenReachError)
          return refuse(c, 'outside_reach', requested, credential?.holder);
        throw err;
      }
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
