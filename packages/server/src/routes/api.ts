import type { OpenAPIHono } from '@hono/zod-openapi';
import { join } from 'node:path';
import { loadConfig, type CloneOptions, type ConversationLockManager } from '@archon/core';
import { webPushPayloadSchema } from '@archon/core/schemas/web-push';
import { assertAbsoluteDefaultCwd } from '@archon/core/db/codebase-path';
import * as codebaseDb from '@archon/core/db/codebases';
import { requireUserAiPrefs } from '@archon/core/db/user-ai-prefs-store';
import { providerRegistry } from '@archon/providers';
import { knownUserIn } from '@archon/core/workflows/binding-acceptance';
import { changeMergeState, viewWorkItem } from '@archon/adapters/forge-host';
import { getPluginsPath } from '@archon/paths';
import { getArchonConfigPath, getArchonHome } from '@archon/paths/archon-paths';
import { marketplacePlugins } from '@archon/core/plugins/catalog';
import { changePlugin } from '@archon/core/plugins/change';
import { installedPlugins } from '@archon/core/plugins/installed';
import { appVersion } from '../app-version';
import {
  registeredProjectForPath,
  registeredProjectKeyForPath,
} from '@archon/core/services/codebase-checkout-resolver';
import { createDiscoveryCache } from '@archon/core/workflows/discovery-cache';
import { readPackGraph } from '@archon/core/workflows/pack-graph';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { getTriggersPath, launchProjectKey } from '@archon/core/workflows/run-ended';
import type { WebAdapter } from '../adapters/web';
import {
  conversationLockSseEventSchema,
  messagesStoredSseEventSchema,
  warningSseEventSchema,
} from '../adapters/web/conversation-event.schemas';
import {
  dagNodeSseEventSchema,
  startsChangedSseEventSchema,
  workflowStepSseEventSchema,
} from '../adapters/web/workflow-event.schemas';
import { isApiGateEnabled } from '../auth';
import type { AttentionRouter } from '../services/attention-router';
import { createProjectForgeReader } from '../services/project-forge';
import { hostForgeAccess, projectCredentialEnv } from '@archon/core/services/project-forge-access';
import type { ItemTracker } from '@archon/adapters/item-tracker/item-tracker';
import type { WebPushDestination } from '../services/web-push';
import { serverForgeOptions } from '../services/forge-options';
import { type OperatorRoutes, webOnlyOperatorRoutes } from '../services/operator-routes';
import { routeStores } from '../services/route-stores';
import { identifyOptionalWebUser, requireWebUser } from './api-request-auth';
import { registerApiGate } from './api-gate';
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
import { keptMarketplace, registerPluginRoutes } from './api.plugins';
import { registerProjectForgeRoute } from './api.project-forge';
import { registerProviderKeyRoutes } from './api.provider-keys';
import { registerProviderRoutes } from './api.providers';
import { registerAttentionStreamRoute, registerRunAttentionRoutes } from './api.run-attention';
import { registerRunGraphRoute } from './api.run-graph';
import { registerUserAiPrefsRoutes } from './api.user-ai-prefs';
import { registerWebPushRoutes } from './api.web-push';
import { registerDashboardRunsRoute, registerWorkflowRunReadRoutes } from './api.workflow-runs';
import { registerWorkflowListRoute } from './api.workflows';
import { messageAttachmentsSchema } from './schemas/conversation.schemas';
import type { AppCommit } from './schemas/system.schemas';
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
    /**
     * The operator table's routes over this server's operator deps, shared with its chat
     * surfaces (`operatorRoutes`). Without them (the API-types generator, route tests) the
     * routes run over deps for a server that hosts only Web chat (`webOnlyOperatorRoutes`).
     */
    operator?: OperatorRoutes;
  } = {}
): ApiRoutes {
  const operator = host.operator ?? webOnlyOperatorRoutes(webAdapter, registration);
  const stores = routeStores();
  const dispatchToOrchestrator = operator.dispatch(webAdapter, lockManager);

  app.openAPIRegistry.register('DagNodeSseEvent', dagNodeSseEventSchema);
  app.openAPIRegistry.register('WorkflowStepSseEvent', workflowStepSseEventSchema);
  app.openAPIRegistry.register('StartsChangedSseEvent', startsChangedSseEventSchema);
  app.openAPIRegistry.register('MessagesStoredSseEvent', messagesStoredSseEventSchema);
  app.openAPIRegistry.register('WarningSseEvent', warningSseEventSchema);
  app.openAPIRegistry.register('ConversationLockSseEvent', conversationLockSseEventSchema);
  app.openAPIRegistry.register('MessageAttachments', messageAttachmentsSchema);
  app.openAPIRegistry.register('WorkflowEventType', workflowEventTypeSchema);
  app.openAPIRegistry.register('WebPushPayload', webPushPayloadSchema);
  app.openAPIRegistry.register(RUN_ATTENTION_SCHEMA_NAME, runAttentionSchema);
  app.openAPIRegistry.register(START_CAUSE_SCHEMA_NAME, startCauseApiSchema);

  registerApiGate(app);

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
  registerRunAttentionRoutes(app, operator.attention);
  operator.register(app);
  registerItemRoutes(app, stores);
  registerAttentionStreamRoute(app, stores.watchAttention);
  registerDashboardRunsRoute(app, stores);
  registerConversationProcessingRoute(app, { lockManager });
  registerWorkflowRunReadRoutes(app, stores);
  registerRunGraphRoute(app, {
    getRun: id => stores.store.getWorkflowRun(id),
    workflowOfRun: stores.workflowOfRun,
  });
  registerMetricsRoute(app, stores.store);
  registerMetricViewsRoute(app, {
    codebaseCwd: async id => (await codebaseDb.getCodebase(id))?.default_cwd ?? null,
    loadConfig,
  });
  registerObservingRoute(app, { lastPass: () => readWakeLastPass() });
  registerForgeRoutes(app, {
    remote: async id => {
      const codebase = await codebaseDb.getCodebase(id);
      return codebase === null ? undefined : codebase.repository_url;
    },
    deliveredRun: deliveredRunFrom(stores.store, run => operator.attention.queue.branchOf(run)),
    changeMergeState: (lookup, branches) => changeMergeState(lookup, branches, serverForgeOptions),
    viewWorkItem: (number, remote) => viewWorkItem(number, remote, serverForgeOptions),
    answerFile: forgeAnswerFile(() => join(getArchonHome(), 'cache', 'forge-subjects.json')),
  });
  const packDiscovery = createDiscoveryCache(loadConfig, root =>
    discoverWorkflowsWithConfig(root, loadConfig)
  );
  const packCodebaseCwd = async (id: string): Promise<string | null> =>
    (await codebaseDb.getCodebase(id))?.default_cwd ?? null;
  const packGraphDeps = {
    loadConfig,
    triggersDirectory: getTriggersPath,
    projectKeyOf: launchProjectKey(path => registeredProjectKeyForPath(path, codebaseDb)),
    projectOf: (path: string) => registeredProjectForPath(path, codebaseDb),
    isKnownUser: knownUserIn(stores.records.users),
    githubDeps: stores.githubDeps,
    providers: providerRegistry,
    getUserAiPrefs: requireUserAiPrefs,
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
  const pluginEnvironment = () => ({
    pluginsDir: getPluginsPath(),
    configPath: getArchonConfigPath(),
    archonVersion: appVersion,
  });
  registerPluginRoutes(app, {
    installed: options => installedPlugins(pluginEnvironment(), options),
    change: (change, plugin) => changePlugin(change, plugin, pluginEnvironment()),
    marketplace: keptMarketplace(() => marketplacePlugins(pluginEnvironment())),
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
      credentialEnv: projectCredentialEnv(stores.githubDeps),
      now: () => new Date(),
    }),
  });
  registerWebPushRoutes(app, attention);
  registerHealthRoutes(app, { lockManager, activePlatforms, attention, commit });
  return {
    warmPackDiscovery: async () => {
      let codebases: Awaited<ReturnType<typeof codebaseDb.listCodebaseClaims>>;
      try {
        codebases = await codebaseDb.listCodebaseClaims();
      } catch (error) {
        // Nothing is warmed; each graph route discovers on its first read as it would anyway.
        getLog().warn({ err: error }, 'api.pack_discovery_warm_failed');
        return;
      }
      for (const codebase of codebases) {
        try {
          assertAbsoluteDefaultCwd(codebase.default_cwd, codebase.name);
          await packDiscovery(codebase.default_cwd);
        } catch (error) {
          // The graph route discovers again on its first read and reports the error there.
          getLog().warn({ err: error, codebaseId: codebase.id }, 'api.pack_discovery_warm_failed');
        }
      }
    },
  };
}
