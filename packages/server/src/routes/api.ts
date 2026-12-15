import type { OpenAPIHono } from '@hono/zod-openapi';
import { cors } from 'hono/cors';
import { join } from 'node:path';
import { loadConfig, type CloneOptions, type ConversationLockManager } from '@archon/core';
import { webPushPayloadSchema } from '@archon/core/schemas/web-push';
import {
  createSqlWorkflowHost,
  createSqlWorkflowOperations,
  createWorkflowHostStore,
} from '@archon/core/workflows/sql-host';
import { createWorkflowDeps, createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { triggerRetryDeps } from '@archon/core/operations/trigger-operations';
import { runRestartDeps } from '@archon/core/operations/run-restart-operation';
import { defaultTriggerHost } from '@archon/core/workflows/trigger-host';
import * as codebaseDb from '@archon/core/db/codebases';
import { getUserById } from '@archon/core/db/users';
import { homeBackupInstall } from '@archon/core/operations/home-backup';
import { operatorAttentionQueue } from '@archon/core/operations/attention-queue';
import { changeMergeState, forgePluginsOnce, viewWorkItem } from '@archon/adapters/forge-host';
import { getArchonHome } from '@archon/paths/archon-paths';
import {
  registeredProjectForPath,
  registeredProjectKeyForPath,
} from '@archon/core/services/codebase-checkout-resolver';
import { createDiscoveryCache } from '@archon/core/workflows/discovery-cache';
import { readPackGraph } from '@archon/core/workflows/pack-graph';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { getTriggersPath, launchProjectKey } from '@archon/core/workflows/run-ended';
import { providerRegistry } from '@archon/providers';
import type { WebAdapter } from '../adapters/web';
import { appVersion } from '../app-version';
import { dagNodeSseEventSchema } from '../adapters/web/workflow-event.schemas';
import { isApiGateEnabled } from '../auth';
import type { AttentionRouter } from '../services/attention-router';
import {
  createProjectForgeReader,
  hostForgeAccess,
  projectCredentialEnv,
} from '../services/project-forge';
import type { ItemTracker } from '@archon/adapters/item-tracker/item-tracker';
import type { WebPushDestination } from '../services/web-push';
import { serverContinueRun } from '../services/workflow-resume-service';
import { createOrchestratorDispatch } from './api-message-dispatch';
import { identifyOptionalWebUser, requireWebUser, resolveAuthContext } from './api-request-auth';
import { registerArtifactRoutes } from './api.artifacts';
import { registerAuthRoutes } from './api.auth';
import { registerCodebaseEnvironmentRoute, registerCodebaseRoutes } from './api.codebases';
import { registerConfigRoutes } from './api.config';
import { registerConversationRoutes } from './api.conversations';
import { registerConversationProcessingRoute } from './api.conversation-processing';
import { deliveredRunFrom, registerForgeRoutes } from './api.forge';
import { forgeAnswerFile } from './forge-answer-file';
import { getLog } from './api-route-kit';
import { registerHealthRoutes } from './api.health';
import { registerItemRoutes } from './api.items';
import { registerMessageRoutes } from './api.messages';
import { registerObservingRoute } from './api.observing';
import { registerMetricViewsRoute, registerMetricsRoute } from './api.metrics';
import { registerPackGraphRoute } from './api.packs';
import { registerProjectForgeRoute } from './api.project-forge';
import { registerProviderKeyRoutes } from './api.provider-keys';
import { registerProviderRoutes } from './api.providers';
import { registerAttentionStreamRoute, registerRunAttentionRoutes } from './api.run-attention';
import { registerOperatorOperationRoutes } from './api.operator-operations';
import { deleteProject } from '@archon/core/operations/project-delete';
import type { QueuedStartDrain } from '@archon/core/operations/queued-start-drain';
import { registerRunCleanupRoutes, registerRunControlRoutes } from './api.run-control';
import { registerUserAiPrefsRoutes } from './api.user-ai-prefs';
import { registerWebPushRoutes } from './api.web-push';
import { registerWorkflowRunLaunchRoute } from './api.workflow-run-launch';
import { registerDashboardRunsRoute, registerWorkflowRunReadRoutes } from './api.workflow-runs';
import { registerWorkflowListRoute } from './api.workflows';
import type { AppCommit } from './schemas/system.schemas';
import type { ObservingSource } from '@archon/core/workflows/source-plugins';
import { readWakeLastPass } from '@archon/core/workflows/wake-last-pass';
import {
  RUN_ATTENTION_SCHEMA_NAME,
  runAttentionSchema,
  workflowEventTypeSchema,
} from './schemas/workflow.schemas';
import { START_CAUSE_SCHEMA_NAME, startCauseApiSchema } from './schemas/dashboard-runs.schemas';

/**
 * Register all /api/* routes on the Hono app, one registrar per area.
 *
 * The registrar call order is the order of `paths` in the OpenAPI document and in the
 * generated web client types, so `check:api-types` fails on any reorder. Each module
 * keeps its own Hono match-order constraints beside the routes they order.
 */
/** What the server does with its API routes once it is listening. */
export interface ApiRoutes {
  /**
   * Discovers each registered project's workflows once, one project at a time, so the first
   * board after a start does not pay for discovery (DESIGN.md, "Speed is a requirement").
   * Never throws.
   */
  warmPackDiscovery: () => Promise<void>;
}

export function registerApiRoutes(
  app: OpenAPIHono,
  webAdapter: WebAdapter,
  lockManager: ConversationLockManager,
  activePlatforms?: readonly string[],
  attention?: {
    webPush: WebPushDestination;
    router: AttentionRouter;
    tracker?: Pick<ItemTracker, 'health'>;
  },
  registration: Pick<CloneOptions, 'githubAppAuth'> = {},
  commit?: AppCommit,
  host: {
    observing?: readonly ObservingSource[];
    /**
     * Drain this server's resource-start host, for an operation that opens room for queued
     * starts (`capacity set`). Without one (a server
     * that hosts no starts, the API-types generator) a set drains nothing and says so.
     */
    drainQueuedStarts?: () => Promise<QueuedStartDrain>;
    /**
     * Whether this server's continuation scheduler wakes due runs (false under `--no-wake`).
     * Without it (the API-types generator, route tests) a signal reports that this server
     * does not continue the run.
     */
    wakes?: boolean;
  } = {}
): ApiRoutes {
  const {
    observing = [],
    drainQueuedStarts = async () => ({ hostIds: [], failures: [] }),
    wakes = false,
  } = host;
  const operations = createSqlWorkflowOperations();
  const dispatchToOrchestrator = createOrchestratorDispatch(webAdapter, lockManager);

  app.openAPIRegistry.register('DagNodeSseEvent', dagNodeSseEventSchema);
  app.openAPIRegistry.register('WorkflowEventType', workflowEventTypeSchema);
  app.openAPIRegistry.register('WebPushPayload', webPushPayloadSchema);
  app.openAPIRegistry.register(RUN_ATTENTION_SCHEMA_NAME, runAttentionSchema);
  app.openAPIRegistry.register(START_CAUSE_SCHEMA_NAME, startCauseApiSchema);

  // CORS for Web UI — allow-all is fine for a single-developer tool.
  // Override with WEB_UI_ORIGIN env var to restrict if exposing publicly.
  app.use('/api/*', cors({ origin: process.env.WEB_UI_ORIGIN || '*' }));

  // Server-side access gate: when web auth is enabled (and not opted out via
  // ARCHON_WEB_AUTH_REQUIRED=false), every /api/* request must resolve to an
  // identity or get 401 — this is what makes Better Auth the real access
  // boundary so a reverse-proxy auth sidecar can retire. Public exceptions:
  //   - /api/auth/* — the login/status/device-flow surface (can't gate login)
  //   - /api/health* — the Docker/uptime healthcheck MUST stay reachable
  // /webhooks/* (HMAC-verified) is outside /api/* and untouched. No-op when web
  // auth is disabled (solo/local unchanged).
  //
  // SECURITY: resolveAuthContext also accepts the trusted reverse-proxy header
  // (`webAuthHeaderName()`) as an identity. That header
  // is only safe to trust when the app is reachable solely through a proxy that
  // STRIPS it from inbound requests (or the app binds 127.0.0.1). If you retire
  // the proxy auth sidecar, the proxy MUST still strip that header — otherwise a
  // client can forge it and walk straight through this gate.
  const PUBLIC_API_GATE_PREFIXES = ['/api/auth/', '/api/health'];
  app.use('/api/*', async (c, next) => {
    if (!isApiGateEnabled()) return next();
    const path = c.req.path;
    if (PUBLIC_API_GATE_PREFIXES.some(p => path === p || path.startsWith(p))) return next();
    if (await resolveAuthContext(c)) return next();
    // Soft resolution reads an identity-backend outage as "signed out"; the strict
    // path tells the two apart so an outage is a 503, not a 401.
    const strict = await requireWebUser(c, 'Authentication required');
    return 'error' in strict ? strict.error : next();
  });

  registerAuthRoutes(app);
  registerProviderKeyRoutes(app);
  registerUserAiPrefsRoutes(app);
  registerConversationRoutes(app, { dispatchToOrchestrator });
  registerMessageRoutes(app, { webAdapter, dispatchToOrchestrator, lockManager });
  registerCodebaseRoutes(app, registration);

  app.doc('/api/openapi.json', {
    openapi: '3.0.0',
    info: { title: 'Archon API', version: '1.0.0' },
  });

  registerWorkflowListRoute(app);
  registerWorkflowRunLaunchRoute(app, { dispatchToOrchestrator });
  // One queue for the attention routes and the forge routes' delivered-run reads.
  const workflowStore = createWorkflowStore();
  const hostStore = createWorkflowHostStore();
  const queueSource = operatorAttentionQueue(workflowStore, hostStore.isolation);
  const attentionItems = { queue: queueSource, operations };
  registerRunAttentionRoutes(app, attentionItems);
  registerOperatorOperationRoutes(app, {
    ...attentionItems,
    // The one role lookup the table reads to check an admin-only operation's caller.
    roleOf: async userId => (await getUserById(userId))?.role,
    projects: { codebases: codebaseDb, deleteProject },
    // A retry's start is prepared by its host's drain, as an answer's starts are: on this
    // server's trigger host at its next continuation tick, or by another host's drain.
    ...triggerRetryDeps({ deps: createWorkflowDeps(), records: createWorkflowHostStore() }),
    // A restart is recorded for this server's trigger host (`createResourceStarts`, the
    // install's default host), whose drain prepares and admits it before the operation reads
    // it back, so the answer names the new run.
    ...runRestartDeps(
      { deps: createWorkflowDeps(), records: createWorkflowHostStore() },
      {
        hostId: defaultTriggerHost().hostId,
        started: async () => {
          await drainQueuedStarts();
        },
      }
    ),
    runTargets: { store: workflowStore, codebases: hostStore.codebases },
    continueRun: serverContinueRun(webAdapter),
    // Reported, not run here: the scheduler admits a signalled wait as due on its next tick,
    // so the request does not wait for the run.
    continueSignaledWait: async (_ref, runId) => ({
      runId,
      kind: wakes ? 'scheduled' : 'not_scheduled',
    }),
    drainQueuedStarts,
    capacity: { store: createWorkflowStore() },
    itemConfig: { store: workflowStore },
    items: { store: workflowStore },
    rulings: { store: workflowStore },
    itemRecords: { store: workflowStore },
    landings: { store: workflowStore },
    holds: { store: workflowStore, codebases: hostStore.codebases },
    install: homeBackupInstall(appVersion),
  });
  registerItemRoutes(app);
  // A host per stream keeps registration free of I/O; the API-types generator registers too.
  registerAttentionStreamRoute(app, (listener, options) =>
    createSqlWorkflowHost().engine.watchAttention(listener, options)
  );
  registerDashboardRunsRoute(app);
  registerConversationProcessingRoute(app, { lockManager });
  registerRunControlRoutes(app, operations);
  registerRunCleanupRoutes(app, operations);
  registerWorkflowRunReadRoutes(app);
  registerMetricsRoute(app, createWorkflowStore());
  registerMetricViewsRoute(app, {
    codebaseCwd: async id => (await codebaseDb.getCodebase(id))?.default_cwd ?? null,
    loadConfig,
  });
  registerObservingRoute(app, { observing, lastPass: () => readWakeLastPass() });
  // One forge plugin search for every lookup these routes make (`forgePluginsOnce`), made on
  // the first lookup: registering the routes reads nothing, not even the home.
  let forgePlugins: ReturnType<typeof forgePluginsOnce> | undefined;
  const forgeOptions = {
    plugins: () => (forgePlugins ??= forgePluginsOnce(process.env))(),
    env: process.env,
  };
  registerForgeRoutes(app, {
    remote: async id => {
      const codebase = await codebaseDb.getCodebase(id);
      return codebase === null ? undefined : codebase.repository_url;
    },
    deliveredRun: deliveredRunFrom(createWorkflowStore(), run => queueSource.branchOf(run)),
    changeMergeState: (lookup, branches) => changeMergeState(lookup, branches, forgeOptions),
    viewWorkItem: (number, remote) => viewWorkItem(number, remote, forgeOptions),
    answerFile: forgeAnswerFile(() => join(getArchonHome(), 'cache', 'forge-subjects.json')),
  });
  const packDiscovery = createDiscoveryCache(loadConfig, root =>
    discoverWorkflowsWithConfig(root, loadConfig, providerRegistry)
  );
  const packCodebaseCwd = async (id: string): Promise<string | null> =>
    (await codebaseDb.getCodebase(id))?.default_cwd ?? null;
  const packGraphDeps = {
    loadConfig,
    providers: providerRegistry,
    triggersDirectory: getTriggersPath,
    projectKeyOf: launchProjectKey(path => registeredProjectKeyForPath(path, codebaseDb)),
    projectOf: (path: string) => registeredProjectForPath(path, codebaseDb),
    // Discovery is kept while the files it reads are unchanged (discovery-cache.ts).
    discover: packDiscovery,
  };
  registerPackGraphRoute(app, {
    codebaseCwd: packCodebaseCwd,
    readPackGraph: (cwd: string, pack: string, workflowSource?: string) =>
      readPackGraph(
        cwd,
        pack,
        packGraphDeps,
        workflowSource === undefined ? {} : { workflowSource }
      ),
  });
  registerArtifactRoutes(app);
  registerConfigRoutes(app);
  registerProviderRoutes(app);
  registerCodebaseEnvironmentRoute(app);
  registerProjectForgeRoute(app, {
    getCodebase: codebaseDb.getCodebase,
    // The read uses the caller's own credential. A caller whose identity fails to resolve is
    // refused instead of reading with the shared one; only an anonymous one may use it.
    caller: async c =>
      isApiGateEnabled()
        ? requireWebUser(c, 'Authentication required')
        : identifyOptionalWebUser(c),
    readProjectForge: createProjectForgeReader({
      ...hostForgeAccess(),
      credentialEnv: projectCredentialEnv(() => createSqlWorkflowHost().deps),
      now: () => new Date(),
    }),
  });
  registerWebPushRoutes(app, attention);
  registerHealthRoutes(app, { lockManager, activePlatforms, attention, commit });
  return {
    warmPackDiscovery: async () => {
      let codebases: Awaited<ReturnType<typeof codebaseDb.listCodebases>>;
      try {
        codebases = await codebaseDb.listCodebases();
      } catch (error) {
        // Nothing is warmed; each graph route discovers on its first read as it would anyway.
        getLog().warn({ err: error }, 'api.pack_discovery_warm_failed');
        return;
      }
      for (const codebase of codebases) {
        if (!codebase.default_cwd) continue;
        try {
          await packDiscovery(codebase.default_cwd);
        } catch (error) {
          // The graph route discovers again on its first read and reports the error there.
          getLog().warn({ err: error, codebaseId: codebase.id }, 'api.pack_discovery_warm_failed');
        }
      }
    },
  };
}
