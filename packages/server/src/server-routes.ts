import { existsSync } from 'fs';
import { OpenAPIHono } from '@hono/zod-openapi';
import { pool, type ConversationLockManager, type IGitHubAppAuthProvider } from '@archon/core';
import { resolveGitHubHost } from '@archon/git';
import { getSourceWebDistDir } from '@archon/paths';
import { parseBasePath } from './base-path';
import { serveWebUi } from './static-cache';
import type { WebAdapter } from './adapters/web';
import { type ApiRoutes, registerApiRoutes } from './routes/api';
import type { AppCommit } from './routes/schemas/system.schemas';
import type { AttentionRouter } from './services/attention-router';
import type { ItemTracker } from '@archon/adapters/item-tracker/item-tracker';
import type { WebPushDestination } from './services/web-push';
import { registerGithubWebhookRoute, registerWebhookSourceRoutes } from './routes/webhooks';
import type { WebhookSourcePluginHost } from '@archon/core/workflows/source-plugins';
import {
  type GitCredentialRun,
  publishEngineGitCredential,
  registerGitCredentialRoute,
} from './git-credential-route';
import { getWorkflowRun } from '@archon/core/db/workflow-run-reads';
import { getCodebase } from '@archon/core/db/codebases';
import { githubAppProject } from '@archon/workflows/run-credential-env';
import { getAuth, getSignupMode, isArchonOwnedAuthPath } from './auth';
import type { PlatformAdapters } from './platform-adapters';
import { getLog } from './server-log';

export interface ServerRouteDeps {
  webAdapter: WebAdapter;
  lockManager: ConversationLockManager;
  activePlatforms: readonly string[];
  attention: {
    webPush: WebPushDestination;
    router: AttentionRouter;
    tracker: ItemTracker | undefined;
  };
  adapters: PlatformAdapters;
  /** Present whenever GitHub App credentials are configured, webhooks or not. */
  githubAppAuthProvider: IGitHubAppAuthProvider | null;
  webhookSources: WebhookSourcePluginHost | undefined;
  requestResourceStartDrain: () => void;
  webDistPath: string | undefined;
  commit: AppCommit | undefined;
}

/** Registers every HTTP route in precedence order; the SPA fallback comes last. */
export function registerServerRoutes(app: OpenAPIHono, deps: ServerRouteDeps): ApiRoutes {
  const { adapters } = deps;

  // Global error handler for unhandled exceptions
  app.onError((err, c) => {
    getLog().error({ err, path: c.req.path, method: c.req.method }, 'unhandled_request_error');
    return c.json({ error: 'Internal server error' }, 500);
  });

  mountWebAuth(app);

  // Register Web UI API routes
  const api = registerApiRoutes(
    app,
    deps.webAdapter,
    deps.lockManager,
    deps.activePlatforms,
    deps.attention,
    { githubAppAuth: deps.githubAppAuthProvider ?? undefined },
    deps.commit,
    deps.webhookSources?.observing
  );

  // GitHub webhook endpoint
  if (adapters.github) {
    registerGithubWebhookRoute(app, adapters.github);
    getLog().info('github_webhook_registered');
  }
  if (deps.webhookSources) {
    registerWebhookSourceRoutes(app, deps.webhookSources, deps.requestResourceStartDrain);
    getLog().info('webhook_sources_registered');
  }
  if (deps.githubAppAuthProvider) {
    registerGitCredentialRoute(
      app,
      {
        host: resolveGitHubHost(),
        tokens: deps.githubAppAuthProvider,
        readRun: readGitCredentialRun,
      },
      publishEngineGitCredential()
    );
  }

  registerHealthRoutes(app, deps.lockManager);

  // Serve web UI static files in production
  if (process.env.NODE_ENV === 'production' || !process.env.WEB_UI_DEV) {
    // Without an explicit path this is a source checkout or the Docker image,
    // where the web UI is whatever `bun run build:web` produced. The resolved
    // path is absolute because CWD varies with `bun --filter`.
    const webDistPath = deps.webDistPath ?? getSourceWebDistDir();

    if (!existsSync(webDistPath)) {
      getLog().warn({ webDistPath }, 'web_dist_not_found');
    }

    serveWebUi(app, webDistPath, parseBasePath(process.env.ARCHON_BASE_PATH));
  }
  return api;
}

/**
 * Opt-in web auth (Better Auth). Mount the handler at /api/auth/* AFTER
 * app.onError and BEFORE registerApiRoutes (so it wins over the '*' SPA
 * fallback). getAuth() returns null when web auth is disabled — solo/SQLite
 * installs mount nothing and behave exactly as before.
 *
 * Better Auth's basePath is /api/auth, so its handler is a catch-all under
 * that prefix. Archon ALSO owns a few /api/auth/* routes (status + the GitHub
 * device flow) registered later in registerApiRoutes. To avoid shadowing
 * them, explicitly fall through (next()) for those Archon-owned paths so the
 * later route handlers run; everything else under /api/auth/* is Better Auth.
 * DELETE isn't registered here, so DELETE /api/auth/github is never
 * intercepted either. (Raw app.on, not registerOpenApiRoute: Better Auth is
 * an external handler serving its own non-OpenAPI surface, like the webhooks.)
 */
function mountWebAuth(app: OpenAPIHono): void {
  const webAuth = getAuth();
  if (!webAuth) return;
  // isArchonOwnedAuthPath (in ./auth/config) is the single source of truth for
  // which /api/auth/* paths fall through to Archon's own handlers vs. Better
  // Auth. A guard test asserts every Archon-registered /api/auth/* route is in
  // it, so adding a route without exempting it fails CI rather than 404ing live.
  app.on(['POST', 'GET'], '/api/auth/*', (c, next) => {
    if (isArchonOwnedAuthPath(c.req.path)) return next();
    return webAuth.handler(c.req.raw);
  });
  getLog().info('web_auth.handler_registered');
  // Safe-default signal: web auth is on but no allowlist + no open-signup flag
  // → self-serve registration is OFF. Surface it so an operator who meant to
  // invite teammates isn't silently locked out of signups.
  if (getSignupMode() === 'disabled') {
    getLog().warn(
      {
        hint: 'Set ARCHON_AUTH_ALLOWED_EMAILS to invite users, or ARCHON_AUTH_OPEN_SIGNUP=true for open signup.',
      },
      'web_auth.signup_disabled_no_allowlist'
    );
  }
}

function registerHealthRoutes(app: OpenAPIHono, lockManager: ConversationLockManager): void {
  app.get('/health', c => {
    return c.json({ status: 'ok' });
  });

  app.get('/health/db', async c => {
    try {
      await pool.query('SELECT 1');
      return c.json({ status: 'ok', database: 'connected' });
    } catch (error) {
      getLog().error({ err: error }, 'health_check_db_failed');
      return c.json({ status: 'error', database: 'disconnected' }, 500);
    }
  });

  app.get('/health/concurrency', c => {
    const { active, queuedTotal, maxConcurrent } = lockManager.getStats();
    return c.json({ status: 'ok', active, queuedTotal, maxConcurrent });
  });
}

/** A run as the git credential endpoint checks it: its status, metadata and GitHub project. */
async function readGitCredentialRun(runId: string): Promise<GitCredentialRun | null> {
  const run = await getWorkflowRun(runId);
  if (!run) return null;
  const codebase = run.codebase_id ? await getCodebase(run.codebase_id) : null;
  let project: GitCredentialRun['project'] = null;
  if (codebase) {
    try {
      project = githubAppProject(codebase);
    } catch (err) {
      // The remote is on the GitHub host but names no owner/repo, so the run has no project
      // to reach. The error never carries the remote, which may embed a credential.
      getLog().warn(
        { err, runId, codebaseId: codebase.id },
        'internal.git_credential_project_unreadable'
      );
    }
  }
  return { status: run.status, metadata: run.metadata, project };
}
