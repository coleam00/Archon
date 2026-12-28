/**
 * Remote Coding Agent - Main Entry Point
 * Multi-platform AI coding assistant (Web UI, GitHub, chat plugins)
 */

// Strip CWD .env keys FIRST — before any application imports read process.env.
// Bun auto-loads .env/.env.local/.env.development/.env.production from CWD;
// when `bun run dev:server` is run from inside a target repo those keys leak
// into the server process. stripCwdEnv() removes them before ~/.archon/.env loads.
import '@archon/paths/strip-cwd-env-boot';
// ESM dependencies evaluate before this module's body reads configuration.
import './boot/load-env';
import { BUNDLED_IS_BINARY } from '@archon/paths';

// Workflow scripts started by this server call back into the CLI through the
// same host command the CLI publishes for its own runs.
import { publishArchonCliCommand } from '@archon/paths/cli-command';
import { publicUrl } from '@archon/paths/public-url';
import type { ServerLaunchOptions } from '@archon/paths/server-launch';
if (!BUNDLED_IS_BINARY) publishArchonCliCommand();

import { getArchonConfigPath, getPluginsPath } from '@archon/paths';
import { registerHostProviders } from '@archon/core/providers/register-host-providers';
import { claimPiExtensionProcessError } from '@archon/providers/pi/extension-error-broker';
import { checkAiAuth } from './boot/ai-auth-check';

await registerHostProviders();

import { OpenAPIHono } from '@hono/zod-openapi';
import { validationErrorHook } from './routes/openapi-defaults';
import { defaultPlatformPolicies } from '@archon/adapters/platform-policies';
import { removedAdapterNotices, retiredAdapterNotices } from '@archon/adapters/retired-adapters';
import {
  loadChatPlugins,
  platformPolicies,
  type LoadedChatPlugin,
} from '@archon/core/platforms/chat-plugins';
import { loadConfiguredChatPlugins } from '@archon/core/platforms/configured-chat-plugins';
import { createChatHost } from './chat-host/runtime';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { WebAdapter } from './adapters/web';
import { MessagePersistence } from './adapters/web/persistence';
import { SSETransport } from './adapters/web/transport';
import { WorkflowEventBridge } from './adapters/web/workflow-bridge';
import { DashboardEventPoller, wakeOnLocalEvents } from './adapters/web/dashboard-event-poller';
import { PgNotifyListener } from './adapters/web/pg-notify-listener';
import { AttentionRouter } from './services/attention-router';
import { hostItemTrackerForge, ItemTracker } from '@archon/adapters/item-tracker/item-tracker';
import { WebPushDestination } from './services/web-push';
import {
  createItemWaitObserver,
  createWebhookSourceHost,
  type ItemWaitObserver,
  type WebhookSourcePluginHost,
} from '@archon/core/workflows/source-plugins';
import { createEventSet } from '@archon/core/workflows/event-set';
import {
  eventWatcherRecorder,
  type EventWatcherRecorder,
} from '@archon/core/workflows/event-watchers';
import { oldSourcesNotices, oldSourcesPath } from '@archon/core/workflows/old-event-sources';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import { sourceBells } from '@archon/core/db/source-bells';
import { setRemoteAliasSource } from '@archon/core/services/remote-aliases';
import { pluginRemoteAliases } from '@archon/adapters/forge-host';
import { hostSourceForgeReader } from '@archon/adapters/forge/source-forge-reader';
import { bundledSourcePlugins } from '@archon/adapters/sources/bundled';
import { createServerResourceStartHost } from './services/resource-start-hosting';
import type { QueuedStartDrain } from '@archon/core/operations/queued-start-drain';
import { createSqlWorkflowHost } from '@archon/core/workflows/sql-host';
import { installTriggerHost, type InstallTriggerHost } from '@archon/core/workflows/trigger-host';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import {
  startWorkflowContinuationScheduler,
  stopWorkflowContinuationScheduler,
} from './services/workflow-resume-service';
import { runDeliveryTarget, type RunDeliveryPlatforms } from './services/run-delivery';
import {
  pool,
  ConversationLockManager,
  startCleanupScheduler,
  stopCleanupScheduler,
  getDbNotificationListener,
  loadConfig,
  logConfig,
  getPort,
  initializeWorkflowGitHubAppAuth,
  isPerUserGitHubEnabled,
  getDatabaseType,
  assertProviderKeysKeyAtBoot,
  type MergedConfig,
} from '@archon/core';
import { recordNodeProcessTrees } from '@archon/workflows/subprocess';
import { getWorkflowEventEmitter } from '@archon/workflows/event-emitter';
import {
  logArchonPaths,
  validateAppDefaultsPaths,
  shutdownTelemetry,
  captureArchonStarted,
  captureArchonActive,
} from '@archon/paths';
import { selectGitHubAuthMode } from '@archon/core/utils/github-auth-mode';
import { closeAuth, isWebAuthEnabled, installHasDistinctUsers, assertWebAuthAtBoot } from './auth';
import { resolveBindHost, type BindHost } from './bind-host';
// From the pure config module: tests mock './auth', and the header name must stay real.
import { webAuthHeaderName } from './auth/config';
import {
  NO_PLATFORM_ADAPTERS,
  startPlatformAdapters,
  type PlatformAdapterContext,
  type PlatformRegistry,
} from './platform-adapters';
import {
  ensureStoreId,
  removeServerRecord,
  writeServerRecord,
} from '@archon/paths/server-discovery';
import { readArchonCommit } from '@archon/git/archon-commit';
import { appVersion } from './app-version';
import { serverForgeOptions } from './services/forge-options';
import { serverOperatorDeps } from './services/operator-deps';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import { registerServerRoutes } from './server-routes';
import { startGitCredentialSource } from '@archon/core/github-auth/git-credential-source';
import { getLog } from './server-log';

export function handleUnhandledRejection(reason: unknown): void {
  if (BUNDLED_IS_BINARY && claimPiExtensionProcessError(reason)) return;
  getLog().fatal({ reason }, 'unhandled_rejection.fatal');
  void exitAfterTelemetryFlush(1);
}

export function handleUncaughtException(
  error: Error,
  origin?: NodeJS.UncaughtExceptionOrigin
): void {
  if (BUNDLED_IS_BINARY && claimPiExtensionProcessError(error)) return;
  getLog().fatal({ err: error, origin }, 'uncaught_exception.fatal');
  void exitAfterTelemetryFlush(1);
}

/**
 * Exit after flushing queued telemetry. Boot failures after `archon_started`
 * otherwise drop that event, since `process.exit` skips pending async work.
 */
export async function exitAfterTelemetryFlush(code: number): Promise<never> {
  await shutdownTelemetry();
  process.exit(code);
}

/** The launch options `archon serve` passes, plus options only in-process callers set. */
export interface ServerOptions extends Omit<ServerLaunchOptions, 'cliVersion'> {
  /** Run in standalone web-only mode (no platform adapters or chat plugins). */
  skipPlatformAdapters?: boolean;
}

export async function startServer(opts: ServerOptions = {}): Promise<void> {
  await assertSqlStore();
  // Every host bash and script node leads its own process group, so a run's cancel ends
  // that run's node trees, and each node's watcher ends its tree if the server dies.
  // The server never ends every tree at once, so the handle is not kept.
  recordNodeProcessTrees();
  const installedChat = await loadChatPlugins(getPluginsPath());
  const configuredChat = opts.skipPlatformAdapters
    ? []
    : await loadConfiguredChatPlugins(getArchonConfigPath(), installedChat);
  const knownChat = [...installedChat, ...configuredChat];
  setPlatformPolicies(platformPolicies(defaultPlatformPolicies, knownChat));
  setRemoteAliasSource(pluginRemoteAliases(serverForgeOptions.plugins));
  // Cleanup needs the installed plugins' policies even when this server hosts no chat.
  const chatPlugins = opts.skipPlatformAdapters ? [] : knownChat;
  getLog().info('server_starting');
  reportDeploymentShape(chatPlugins);

  // Resolve the credential vault key at boot, regardless of GitHub App
  // configuration: a malformed TOKEN_ENCRYPTION_KEY must fail boot here rather
  // than at the first PUT /api/auth/providers/* (when an operator is already wired in).
  assertProviderKeysKeyAtBoot();

  // Database auto-detected: SQLite (default) or PostgreSQL (if DATABASE_URL set)
  // No required environment variables - SQLite works out of the box
  reportAiCredentials();
  await connectDatabase();
  const storeId = ensureStoreId();

  const config = await loadConfig();
  logConfig(config);

  startCleanupScheduler();

  // Note: orphaned-run cleanup intentionally NOT called at server startup.
  // Running it here killed parallel workflow runs from other processes
  // (CLI, adapters) by flipping their `running` rows to `failed` mid-flight.
  // Same lesson the CLI already learned — see packages/cli/src/cli.ts:256-258.
  // Per AGENTS.md "Do not guess lifecycle ownership":
  // surface ambiguous state to users and provide a one-click action instead.
  // Users transition a stuck `running` row via the per-row Cancel/Abandon
  // buttons in the Web UI dashboard, or `archon workflow abandon --run <run-id>`.
  // (`archon workflow cleanup` is a separate command that deletes OLD terminal
  // rows for disk hygiene — it does not handle stuck `running` rows.)
  // See #1216.

  logArchonPaths();

  // Validate app defaults paths (non-blocking, just logs warnings)
  await validateAppDefaultsPaths();

  const maxConcurrent = config.concurrency.maxConversations;
  const lockManager = new ConversationLockManager(maxConcurrent);
  getLog().info({ maxConcurrent }, 'lock_manager_initialized');

  const web = await startWebAdapter();
  const dashboard = await startDashboardFeed(web.transport);
  const registry: PlatformRegistry = {
    workflowPlatforms: new Map([[web.adapter.getPlatformType(), web.adapter]]),
    activePlatforms: ['Web'],
  };
  // Under `--no-wake` this server continues no due run.
  const wakes = !opts.noWake;
  // Fail fast on a misconfigured web-auth secret before serving anything: when
  // web auth is enabled, BETTER_AUTH_SECRET must be long enough to be a real
  // signing key. No-op when web auth is disabled.
  assertWebAuthAtBoot();
  assertPublicUrlAtBoot();
  // Before the trigger host exists: its timer can drain a start at once, and in App mode a
  // run without the credential source is refused.
  const githubAppAuthProvider = startGitHubAppAuth();
  // A drained start streams on the platform of the conversation it names (`startDelivery`).
  const resourceStarts = await createResourceStarts(registry.workflowPlatforms);

  // One set of operator deps for the HTTP API and every chat surface this server hosts. A run
  // resumes on whichever platform it came from, read from the registry when it resumes.
  const operatorDeps = serverOperatorDeps({
    platforms: registry.workflowPlatforms,
    webAdapter: web.adapter,
    drainQueuedStarts: resourceStarts.drain,
    triggerHostId: resourceStarts.triggerHost.hostId,
    wakes,
    appVersion,
    githubAppAuth: githubAppAuthProvider ?? undefined,
  });
  const adapterContext: PlatformAdapterContext = {
    lockManager,
    botName: config.botName,
    registry,
    installedChatIds: new Set(chatPlugins.map(plugin => plugin.descriptor.id)),
    operatorDeps,
  };
  if (!opts.skipPlatformAdapters) warnRetiredAdapters(adapterContext.installedChatIds);
  const chat = await startChatHosting(chatPlugins, config, lockManager, registry, operatorDeps);
  const tracker = config.itemTracker
    ? new ItemTracker(config.itemTracker, hostItemTrackerForge())
    : undefined;
  // Each project's plugin check and activation baseline complete before its first scan.
  await tracker?.activate();

  // Platform adapters (skipped in CLI serve mode or when not configured)
  let adapters = NO_PLATFORM_ADAPTERS;
  if (opts.skipPlatformAdapters) getLog().info('platform_adapters_skipped');
  else adapters = await startPlatformAdapters(adapterContext, githubAppAuthProvider);

  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  const bind = resolveBindHost();
  const port = opts.port ?? (await getPort(bind.hostname));
  const api = registerServerRoutes(app, {
    webAdapter: web.adapter,
    lockManager,
    activePlatforms: registry.activePlatforms,
    attention: { webPush: chat.webPush, router: chat.router, tracker },
    adapters,
    githubAppAuthProvider,
    webhookSources: resourceStarts.webhookSources,
    drainQueuedStarts: resourceStarts.drain,
    operatorDeps,
    webDistPath: opts.webDistPath,
    commit: await readArchonCommit(),
  });

  warnWebAuthHeaderTrust(bind);

  const server = Bun.serve({
    fetch: app.fetch,
    hostname: bind.hostname,
    port,
    idleTimeout: 255, // Max value (seconds) - prevents SSE connections from being killed
  });
  // Bun reports no port only for a unix socket, which this server never binds.
  if (server.port === undefined) throw new Error('Server is listening without a TCP port');
  // The operator's statement of where the server listens and who can reach it.
  getLog().info(
    {
      port: server.port,
      hostname: bind.hostname,
      reachableFrom: bind.loopbackOnly ? 'this-machine' : 'other-machines',
      reason: bind.reason,
    },
    'server_listening'
  );

  // Web background runs execute against a hidden worker conversation but deliver
  // to their visible parent; other runs use their owning conversation directly.
  const wakeHost = createSqlWorkflowHost();
  startWorkflowContinuationScheduler({
    wake: wakes
      ? {
          host: wakeHost,
          resolveDestination: run =>
            runDeliveryTarget(wakeHost.records.conversations, run, registry.workflowPlatforms),
        }
      : undefined,
    onTick: () => {
      resourceStarts.requestDrain();
      resourceStarts.observeWaits();
    },
  });
  if (!wakes) getLog().info('workflow_continuation_wake_disabled');
  getLog().info(resourceStarts.triggerHost, 'resource_start_host_enabled');

  const { eventWatcher } = resourceStarts;
  const shutdown = createShutdown({ web, dashboard, chat, tracker, eventWatcher });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // Published only once shutdown is wired, so a clean stop always removes it.
  recordListeningServer({ port: server.port, host: bind.hostname, storeId });
  chat.host.start();
  chat.router.start();
  tracker?.start();

  // Every unhandled rejection or exception exits: vendor error text (such as the Claude
  // SDK's "Operation aborted") must not decide what gets suppressed. The one exception is
  // a stack-attested Pi extension failure, which goes back to the Pi turn that loaded it.
  process.on('unhandledRejection', handleUnhandledRejection);
  process.on('uncaughtException', handleUncaughtException);

  getLog().info({ activePlatforms: registry.activePlatforms, port }, 'server_ready');

  // Non-blocking: discover each project's workflows once, so the first board is not the one
  // that pays for it. It never throws.
  void api.warmPackDiscovery();

  // Non-blocking: report at startup if this machine has no gh login.
  checkGhAuth(githubAppAuthProvider).catch((err: unknown) => {
    getLog().debug({ err }, 'gh_auth.check_unexpected_error');
  });
}

/** Publish this server in `$ARCHON_HOME/server.json`. Discovery is advisory, so a failed write only warns. */
function recordListeningServer(listening: { port: number; host: string; storeId: string }): void {
  try {
    writeServerRecord({
      pid: process.pid,
      version: appVersion,
      startedAt: new Date().toISOString(),
      ...listening,
    });
  } catch (err) {
    getLog().warn({ err }, 'server_record.write_failed');
  }
}

async function assertSqlStore(): Promise<void> {
  const { loadStoreSelection } = await import('@archon/core/config/store-selection');
  if ((await loadStoreSelection()) === 'files') {
    const { FileStoreUnsupportedError: fileStoreUnsupportedError } = await import(
      '@archon/workflows/file-store'
    );
    throw new fileStoreUnsupportedError('the server (server routes read SQL)');
  }
}

/**
 * Anonymous startup event (self-gates on opt-out, sent at most once a day), plus a daily
 * heartbeat. Flushed by the shutdownTelemetry() call in the SIGINT/SIGTERM
 * shutdown handler. Deployment shape is categorical only — booleans/enums
 * derived from which integrations are configured, never the config values
 * themselves. loadArchonEnv() ran at module load, so process.env is final here.
 */
function reportDeploymentShape(chatPlugins: readonly LoadedChatPlugin[]): void {
  const deploymentShape = {
    dbKind: getDatabaseType(),
    webAuthEnabled: isWebAuthEnabled(),
    multiUser: installHasDistinctUsers(),
    githubAuthMode: selectGitHubAuthMode(process.env).kind,
    chatPluginIds: chatPlugins.map(plugin => plugin.descriptor.id),
  };
  // assertSqlStore refused the file store at boot, so the store is the database.
  captureArchonStarted({ surface: 'server', store: deploymentShape.dbKind, ...deploymentShape });

  // Daily heartbeat so long-running servers stay visible in active-install
  // metrics (a boot-only event undercounts server installs after day one).
  // unref() so the timer never keeps the process alive on shutdown.
  // captureArchonActive is synchronous fire-and-forget (errors swallowed
  // internally) — if it ever becomes async, this callback must not return
  // its promise unhandled.
  const TELEMETRY_HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;
  setInterval(() => {
    captureArchonActive({ surface: 'server', ...deploymentShape });
  }, TELEMETRY_HEARTBEAT_INTERVAL_MS).unref();
}

/**
 * Warn about each agent with no credential Archon can see. Never exits: the agent may
 * be signed in natively, and run preflight refuses one that cannot authenticate. Runs
 * after `registerHostProviders()`, because the matrix reads the provider registry.
 */
function reportAiCredentials(): void {
  for (const event of checkAiAuth(process.env)) getLog()[event.level](event.fields, event.msg);
}

async function connectDatabase(): Promise<void> {
  try {
    await pool.query('SELECT 1');
    getLog().info('database_connected');
  } catch (error) {
    getLog().fatal({ err: error }, 'database_connection_failed');
    await exitAfterTelemetryFlush(1);
  }
}

interface WebPlatform {
  transport: SSETransport;
  persistence: MessagePersistence;
  adapter: WebAdapter;
}

/** The web adapter is always enabled. */
async function startWebAdapter(): Promise<WebPlatform> {
  // Note: Circular references between transport/persistence/workflowBridge are safe because:
  // - transport's cleanup callback references persistence/workflowBridge (declared after, but
  //   only invoked from a grace period timer — well after all constructors complete)
  // - persistence's emitEvent closure references transport.emit (same lazy pattern)
  const transport = new SSETransport(conversationId => {
    // Flush (not clear!) — the orchestrator/workflow may still be writing messages
    // even though the SSE stream disconnected. Clearing the dbId mapping would cause
    // all subsequent messages to be lost (never persisted to DB).
    void persistence.flush(conversationId).catch((e: unknown) => {
      getLog().error({ conversationId, err: e }, 'transport_cleanup_flush_failed');
    });
  });
  const persistence = new MessagePersistence((conversationId, event) =>
    transport.emit(conversationId, event)
  );
  const workflowBridge = new WorkflowEventBridge(transport);
  const adapter = new WebAdapter(transport, persistence, workflowBridge);
  await adapter.start();
  persistence.startPeriodicFlush();
  return { transport, persistence, adapter };
}

interface DashboardFeed {
  poller: DashboardEventPoller;
  stopLocalWake: () => void;
  pgNotifyListener: PgNotifyListener | undefined;
}

/**
 * Stream workflow runs started in ANY process (this server, the `archon` CLI, a detached
 * executor) to the console dashboard. The poller follows the store's event feed
 * and is the dashboard's only source. This server's own workflow events wake it at
 * once; on Postgres, LISTEN/NOTIFY wakes it for other processes' runs too (poll
 * becomes a slow backstop); on SQLite other processes' runs wait for the fast poll.
 */
async function startDashboardFeed(transport: SSETransport): Promise<DashboardFeed> {
  const poller = new DashboardEventPoller(createWorkflowStore());
  const dbNotifier = getDbNotificationListener();
  await poller.start(transport, dbNotifier ? 10_000 : 1_500);
  const stopLocalWake = wakeOnLocalEvents(poller, getWorkflowEventEmitter());
  if (!dbNotifier) return { poller, stopLocalWake, pgNotifyListener: undefined };
  const pgNotifyListener = new PgNotifyListener(dbNotifier, poller);
  await pgNotifyListener.start();
  return { poller, stopLocalWake, pgNotifyListener };
}

function warnRetiredAdapters(installedChatIds: ReadonlySet<string>): void {
  for (const notice of retiredAdapterNotices(process.env, installedChatIds)) {
    getLog().warn(
      { platform: notice.id, hint: `${notice.guidance} Manual install: ${notice.command}` },
      'chat.bundled_adapter_retired'
    );
  }
  for (const notice of removedAdapterNotices(process.env, installedChatIds)) {
    getLog().warn(
      { platform: notice.id, hint: notice.message },
      'platform.bundled_adapter_removed'
    );
  }
}

interface ChatHosting {
  host: ReturnType<typeof createChatHost>;
  webPush: WebPushDestination;
  router: AttentionRouter;
}

async function startChatHosting(
  chatPlugins: readonly LoadedChatPlugin[],
  config: MergedConfig,
  lockManager: ConversationLockManager,
  registry: PlatformRegistry,
  operatorDeps: OperatorDeps
): Promise<ChatHosting> {
  const inlinePlatforms = new Set(
    chatPlugins
      .filter(plugin => plugin.descriptor.capabilities.runEvents)
      .map(plugin => plugin.descriptor.id)
  );
  const host = createChatHost(
    chatPlugins,
    config.streaming,
    lockManager,
    registry.workflowPlatforms,
    registry.activePlatforms,
    operatorDeps,
    { routes: config.attentionNotices, inlinePlatforms }
  );
  // Each route's activation baseline commits before the router's first scan.
  await Promise.all(host.attentionDestinations.map(destination => destination.activate()));
  const webPush = new WebPushDestination(inlinePlatforms);
  const router = new AttentionRouter([webPush, ...host.attentionDestinations], inlinePlatforms);
  for (const plugin of chatPlugins) {
    getLog().info(
      { plugin: plugin.descriptor.id },
      defaultPlatformPolicies.some(policy => policy.id === plugin.descriptor.id)
        ? 'chat.plugin.registered_superseding_bundled_adapter'
        : 'chat.plugin.registered'
    );
  }
  return { host, webPush, router };
}

/**
 * Between continuation ticks, ask each second whether a delivery rang or a wait opened, and
 * run the pass when one did. The delivery may have been taken here or by another server.
 */
function observeWhenRung(observer: ItemWaitObserver, observe: () => void): void {
  let asking = false;
  setInterval(() => {
    if (asking) return;
    asking = true;
    observer
      .rung(new Date())
      .then(rung => {
        if (rung) observe();
      })
      .catch((error: unknown) => {
        getLog().error({ err: error }, 'source_observe_failed');
      })
      .finally(() => {
        asking = false;
      });
  }, 1_000).unref();
}

/**
 * App credentials are a server credential, not part of the webhook adapter: they feed the
 * git credential source and project registration clones with or without WEBHOOK_SECRET.
 * Incomplete App settings, or App credentials beside GH_TOKEN or GITHUB_TOKEN, fail boot here.
 */
function startGitHubAppAuth(): ReturnType<typeof initializeWorkflowGitHubAppAuth> {
  const provider = initializeWorkflowGitHubAppAuth();
  if (!provider) return null;
  if (!isPerUserGitHubEnabled()) {
    getLog().warn(
      'github_app.per_user_disabled — set TOKEN_ENCRYPTION_KEY (and GITHUB_APP_CLIENT_ID) to enable per-user GitHub identity'
    );
  }
  // In App mode, runs and the server's own git get their tokens from a loopback-only
  // source, never from the public listener.
  startGitCredentialSource(provider, createWorkflowStore());
  return provider;
}

async function createResourceStarts(platforms: RunDeliveryPlatforms): Promise<{
  webhookSources: WebhookSourcePluginHost;
  triggerHost: InstallTriggerHost;
  requestDrain: () => void;
  /** Drain this server's hosts and say how it went: what a capacity change waits on. */
  drain: () => Promise<QueuedStartDrain>;
  observeWaits: () => void;
  eventWatcher: EventWatcherRecorder;
}> {
  const workflowHost = createSqlWorkflowHost();
  const webhookSources = createWebhookSourceHost(
    createEventSet({ host: 'server', bundled: bundledSourcePlugins }),
    {
      acceptReceipt: input => workflowHost.deps.store.acceptStartReceipt(input),
      isKnownUser: async id => (await workflowHost.records.users.getUserById(id)) !== null,
      hasDeliveryReceipt: (sourceInstanceId, deliveryId) =>
        workflowHost.deps.store.hasStartReceiptForDelivery(sourceInstanceId, deliveryId),
      getReceipt: id => workflowHost.deps.store.getStartReceipt(id),
      bells: sourceBells,
    }
  );
  // Loaded before the first delivery can arrive; a source that does not load stops nothing.
  await webhookSources.events.refresh();
  // The install's trigger host, which `pack bindings` writes for by default and this
  // server's own starts record on, and the former ids it adopted, whose queued starts drain
  // here too.
  const triggerHost = await installTriggerHost(workflowHost.deps.store);
  const host = createServerResourceStartHost(
    [triggerHost.hostId, ...triggerHost.adoptedHostIds],
    workflowHost,
    platforms
  );
  const requestDrain = (): void => void host.requestDrain();
  const eventWatcher = eventWatcherRecorder('server', warnOldSources());
  const observer = createItemWaitObserver({
    sources: webhookSources,
    store: workflowHost.deps.store,
    forge: hostSourceForgeReader(),
    record: eventWatcher,
  });
  for (const { sourceInstanceId, everySeconds } of observer.observing)
    getLog().info({ sourceInstanceId, everySeconds }, 'webhook_source_observing');
  // Runs on the continuation tick and when a bell rings; the observer keeps each source's interval itself.
  const observeWaits = (): void =>
    void observer
      .pass(new Date())
      .then(reports => {
        if (reports.some(report => report.receipts.length > 0)) requestDrain();
      })
      .catch((error: unknown) => {
        getLog().error({ err: error }, 'source_observe_failed');
      });
  observeWhenRung(observer, observeWaits);
  return {
    webhookSources,
    triggerHost,
    requestDrain,
    drain: host.drain,
    observeWaits,
    eventWatcher,
  };
}

/** What this server says when its environment still names the old sources file, which it does not read. */
function warnOldSources(): TriggerFileReport[] {
  const path = oldSourcesPath();
  const notices = oldSourcesNotices(path === undefined ? [] : [{ by: 'variable', path }]);
  for (const notice of notices) getLog().warn(notice, 'old_event_sources_ignored');
  return notices;
}

/**
 * Refuses a bad `ARCHON_PUBLIC_URL` before binding, rather than at the first run that links to
 * it or login that reads it. Also refuses the removed `BETTER_AUTH_URL`: Better Auth still
 * reads it from the environment on its own, so a leftover value would keep overriding the
 * login origin with no visible cause.
 */
function assertPublicUrlAtBoot(): void {
  publicUrl();
  if (process.env.BETTER_AUTH_URL?.trim())
    throw new Error(
      'BETTER_AUTH_URL was removed: set ARCHON_PUBLIC_URL to the public URL instead, and unset BETTER_AUTH_URL'
    );
}

/**
 * Security guardrail (advisory): the web identity header (ARCHON_WEB_AUTH_HEADER,
 * see webAuthHeaderName) is trusted as-is — Archon attributes web requests to
 * whoever the header names. That is only sound when Archon is reachable SOLELY
 * through a reverse proxy that authenticates and sets the header (loopback bind).
 * On a non-loopback bind any client that can reach the port can forge it:
 * cosmetic misattribution without per-user GitHub, but in per-user mode a forged
 * header can read/disconnect another user's GitHub connection or bind a
 * device-flow token under their identity. WARN (not fatal) so existing exposed
 * installs without per-user identity keep starting — but the misconfiguration is
 * surfaced. The default header name means the trust is live even when
 * ARCHON_WEB_AUTH_HEADER is unset, so per-user mode alone arms this check.
 * Web auth (Better Auth) also keeps the header active as a fallback (proxy
 * deploys / auth-service sidecar), so an enabled install on a public bind
 * gets the same advisory.
 */
function warnWebAuthHeaderTrust(bind: BindHost): void {
  const webAuthHeaderTrustActive =
    Boolean(process.env.ARCHON_WEB_AUTH_HEADER) || isPerUserGitHubEnabled() || isWebAuthEnabled();
  if (webAuthHeaderTrustActive && !bind.loopbackOnly) {
    getLog().warn(
      { hostname: bind.hostname, headerName: webAuthHeaderName() },
      'web_auth.header_trust_on_public_bind'
    );
  }
}

interface ServerServices {
  web: WebPlatform;
  dashboard: DashboardFeed;
  chat: ChatHosting;
  tracker: ItemTracker | undefined;
  eventWatcher: EventWatcherRecorder;
}

/** How long after a stop signal another one is taken for the same request. */
const REPEATED_SIGNAL_MS = 1_000;

/**
 * Graceful shutdown: flush buffered messages, stop services, then close the pool and exit. One
 * Ctrl-C reaches the server more than once, from the terminal and from each script runner above it,
 * so a repeat right after the first signal is ignored. A later one, for a shutdown that hangs, exits
 * at once.
 */
function createShutdown(services: ServerServices): () => void {
  let stoppingSince: number | undefined;
  return () => {
    if (stoppingSince !== undefined) {
      if (performance.now() - stoppingSince >= REPEATED_SIGNAL_MS) process.exit(1);
      return;
    }
    stoppingSince = performance.now();
    getLog().info('server_shutting_down');
    try {
      removeServerRecord(process.pid);
    } catch (err) {
      getLog().warn({ err }, 'server_record.remove_failed');
    }
    stopCleanupScheduler();
    stopWorkflowContinuationScheduler();
    services.web.persistence.stopPeriodicFlush();

    // Flush all buffered messages before stopping adapters
    services.web.persistence
      .flushAll()
      .catch((e: unknown) => {
        getLog().error({ err: e }, 'shutdown_flush_failed');
      })
      .then(() => stopServices(services))
      .then(() => {
        getLog().info('database_pool_closed');
        process.exit(0);
      })
      .catch((error: unknown) => {
        getLog().error({ err: error }, 'database_pool_close_failed');
        process.exit(1);
      });
  };
}

async function stopServices({
  web,
  dashboard,
  chat,
  tracker,
  eventWatcher,
}: ServerServices): Promise<void> {
  await eventWatcher.stop();
  try {
    await tracker?.stop();
  } catch (error) {
    getLog().error({ err: error }, 'item_tracker_stop_error');
  }
  try {
    await chat.router.stop();
    await chat.host.stop();
  } catch (error) {
    getLog().error({ err: error }, 'chat_host_stop_error');
  }
  // Stop adapters (these should not throw, but be defensive)
  try {
    dashboard.stopLocalWake();
    dashboard.pgNotifyListener?.stop();
    dashboard.poller.stop();
    await web.adapter.stop();
  } catch (error) {
    getLog().error({ err: error }, 'adapter_stop_error');
  }

  // Flush queued telemetry events before pool closes the process.
  await shutdownTelemetry();

  // Release the dedicated Better Auth pool (no-op when web auth is off).
  await closeAuth();

  await pool.end();
}

/**
 * Run `gh auth status` and report a missing host login before the work that needs it fails.
 * In App mode the login is optional, and the report must not suggest GH_TOKEN: a token beside
 * the App credentials fails the next boot (see `startGitHubAppAuth`).
 */
async function checkGhAuth(githubAppAuth: ReturnType<typeof startGitHubAppAuth>): Promise<void> {
  const { execFileAsync } = await import('@archon/git');
  try {
    await execFileAsync('gh', ['auth', 'status'], { timeout: 10_000 });
    getLog().info('gh_auth.status_ok');
  } catch {
    if (githubAppAuth) {
      getLog().info(
        'gh_auth.host_login_unavailable — `gh auth status` failed on this machine. Runs on ' +
          'repositories the GitHub App serves do not use its gh login. Merged-worktree cleanup, ' +
          'event sources, the item tracker, and runs of projects with no repository on the ' +
          'GitHub host can use it. Run `gh auth login` if you need one of these.'
      );
      return;
    }
    getLog().warn(
      'gh_auth.status_failed — gh CLI is not authenticated. Workflows using gh commands may fail. ' +
        'Run `gh auth login` or set GH_TOKEN in .env to fix this.'
    );
  }
}

// Run the application when executed directly (not imported as a library)
if (import.meta.main) {
  startServer().catch(async (error: unknown) => {
    getLog().fatal({ err: error }, 'startup_failed');
    await exitAfterTelemetryFlush(1);
  });
}
