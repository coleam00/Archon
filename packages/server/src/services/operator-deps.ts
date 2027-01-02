/**
 * What the operator operations read on this server: built once at boot and shared by every
 * surface the server hosts (the HTTP API, Web chat, chat plugins and GitHub comment chat), so
 * an operation called from any of them runs over the same stores and continues a run the
 * same way.
 */
import * as codebaseDb from '@archon/core/db/codebases';
import * as envVars from '@archon/core/db/env-vars';
import * as namedCredentials from '@archon/core/db/named-credentials';
import * as oauthGrants from '@archon/core/db/oauth-grants';
import * as operatorTokens from '@archon/core/db/operator-tokens';
import { findOrCreateUserByPlatformIdentity, getUserById } from '@archon/core/db/users';
import type { HostWaking } from '@archon/core/operations/answer-continuation';
import { operatorAttentionQueue } from '@archon/core/operations/attention-queue';
import { homeBackupInstall } from '@archon/core/operations/home-backup-install';
import { installOperatorName } from '@archon/core/operations/operator-identity';
import { hostForgeAccess, projectCredentialEnv } from '@archon/core/services/project-forge-access';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import { deleteProject } from '@archon/core/operations/project-delete';
import type { QueuedStartDrain } from '@archon/core/operations/queued-start-drain';
import { runRestartDeps } from '@archon/core/operations/run-restart-operation';
import { runStartDeps } from '@archon/core/operations/run-start-operation';
import { handOffRetryDeps } from '@archon/core/operations/hand-off-retry';
import { startRetryDeps } from '@archon/core/operations/start-retry';
import {
  createSqlWorkflowOperations,
  createWorkflowHostStore,
} from '@archon/core/workflows/sql-host';
import { runReader } from '@archon/core/workflows/run-read';
import { createWorkflowDeps, createWorkflowStore } from '@archon/core/workflows/store-adapter';
import type { CloneOptions } from '@archon/core/handlers/clone';
import { bundledSourcePlugins } from '@archon/adapters/sources/bundled';
import { forgePluginsOnce, resolveSubjectUrl } from '@archon/adapters/forge-host';
import { hostPullRequestReads } from '@archon/adapters/pull-request-reader';
import type { WebAdapter } from '../adapters/web';
import { installHasDistinctUsers } from '../auth';
import { serverForgeOptions } from './forge-options';
import type { RunDeliveryPlatforms } from './run-delivery';
import { serverContinueRun } from './workflow-resume-service';

export interface ServerOperatorHost {
  /** The platforms this server hosts, read when a run continues: a resumed run continues in its own. */
  platforms: RunDeliveryPlatforms;
  /** Told when a run started from Web chat resumes. */
  webAdapter: WebAdapter;
  /**
   * Drain this server's resource-start host, for an operation that opens room for queued
   * starts or writes one (`capacity set`, `run restart`, `run start`). A server that hosts no starts (the
   * API-types generator) drains nothing and says so.
   */
  drainQueuedStarts: () => Promise<QueuedStartDrain>;
  /**
   * The install's trigger host (`installTriggerHost`), which `drainQueuedStarts` drains:
   * a restart or start from this server is recorded on it.
   */
  triggerHostId: string;
  /** Every host this server drains by itself (`serverDrainedHosts`), the trigger host among them. */
  drainedHostIds: readonly string[];
  /** Whether this server's continuation scheduler wakes due runs (false under `--no-wake`). */
  wakes: boolean;
  appVersion: string;
  /** The GitHub App a project registration clones with; none when the install has no App. */
  githubAppAuth?: CloneOptions['githubAppAuth'];
}

export function serverOperatorDeps(host: ServerOperatorHost): OperatorDeps {
  const { drainQueuedStarts, triggerHostId, wakes } = host;
  const store = createWorkflowStore();
  const records = createWorkflowHostStore();
  const openReads = hostPullRequestReads(createWorkflowDeps);
  // An answered pause and a signalled wait are continued by this server's scheduler, when it
  // wakes. The queue's `no_waker` item, an answer and a signal name wakers from this one fact.
  const hostWaking: HostWaking = wakes ? 'wakes' : 'no_wake_server';
  return {
    queue: operatorAttentionQueue(store, records.isolation, hostWaking),
    operations: createSqlWorkflowOperations(),
    turnGithub: createWorkflowDeps(),
    // The one role lookup the table reads to check an admin-only operation's caller.
    userOf: getUserById,
    projects: {
      codebases: codebaseDb,
      renameProject: codebaseDb.renameCodebase,
      isolation: records.isolation,
      moveProject: codebaseDb.moveCodebase,
      deleteProject,
      githubAppAuth: host.githubAppAuth,
    },
    // A retry's start is prepared by its host's drain, as an answer's starts are: on this
    // server's trigger host at its next continuation tick, or by another host's drain.
    ...startRetryDeps({ deps: createWorkflowDeps(), records }, bundledSourcePlugins),
    ...handOffRetryDeps({ deps: createWorkflowDeps(), records }),
    // A restart is recorded on the install's trigger host, whose drain prepares and admits
    // it before the operation reads it back, so the answer names the new run.
    ...runRestartDeps(
      { deps: createWorkflowDeps(), records },
      {
        hostId: async () => triggerHostId,
        started: async () => {
          await drainQueuedStarts();
        },
      }
    ),
    // A start is recorded for this server's trigger host and drained there, as a restart is.
    // The operator's side names no user, so its start runs as the install operator user: the
    // CLI's identity rule, on the CLI's platform, so a start from the console and one from the
    // CLI on this machine record the same user.
    ...runStartDeps(
      { deps: createWorkflowDeps(), records },
      {
        hostId: async () => triggerHostId,
        started: async () => {
          await drainQueuedStarts();
        },
        runAs: async () => {
          const id = installOperatorName(process.env);
          return (await findOrCreateUserByPlatformIdentity('cli', id, id)).id;
        },
        distinctUsers: () => installHasDistinctUsers(),
      }
    ),
    // An order is recorded for the host its binding names, and prepared here when this server
    // drains that host; otherwise it reads `pending` until the host that does.
    itemOrder: {
      host: { deps: createWorkflowDeps(), records },
      resolveSubject: url => resolveSubjectUrl(url, serverForgeOptions),
      started: async () => {
        await drainQueuedStarts();
      },
    },
    runTargets: { store, codebases: records.codebases },
    workflowCheck: {
      codebases: records.codebases,
      users: records.users,
      getUserAiPrefs: createWorkflowDeps().getUserAiPrefs,
      // Not `serverForgeOptions`, which keeps its plugins for the process: a check finds what
      // the CLI's would.
      discoverForgePlugins: () => forgePluginsOnce(process.env)(),
    },
    events: {
      bundled: bundledSourcePlugins,
      codebases: records.codebases,
      store,
      users: records.users,
    },
    endTurns: { store },
    steering: { store },
    nodeSessions: {
      store,
      getConversation: id => records.conversations.getConversationById(id),
      distinctUsers: () => installHasDistinctUsers(),
    },
    continueRun: serverContinueRun(host.platforms, host.webAdapter),
    // No `continueSignaledWait`: a signalled wait is due at once, so it is left to a waker and
    // the request does not wait for the run.
    hostWaking,
    drainsHost: hostId => host.drainedHostIds.includes(hostId),
    drainQueuedStarts,
    capacity: { store },
    runReads: runReader({ store, ...records }),
    runLists: { store },
    runCleanup: { store },
    startRepairs: { store },
    itemConfig: { store },
    items: { store },
    itemRecords: { store },
    landings: { store },
    links: { store },
    itemEnds: { store },
    rulings: { store },
    holds: {
      store,
      codebases: records.codebases,
      readPullRequest: (url, codebaseId) => openReads()(url, codebaseId),
    },
    credentials: { store: namedCredentials, codebases: records.codebases },
    projectEnv: { store: envVars, codebases: records.codebases },
    install: homeBackupInstall(host.appVersion),
    installHealth: {
      readHolds: () => store.listHolds(),
      openRecords: async () => ({
        codebases: records.codebases,
        users: records.users,
        getUserAiPrefs: createWorkflowDeps().getUserAiPrefs,
      }),
      forgeAccess: async () => ({
        ...hostForgeAccess(),
        credentialEnv: projectCredentialEnv(createWorkflowDeps),
      }),
    },
    operatorTokens,
    oauthGrants,
  };
}
