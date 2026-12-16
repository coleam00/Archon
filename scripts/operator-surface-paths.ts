import type { SurfaceName } from './check-operator-surface';

/**
 * The direct paths to operator behaviour that remain outside the operator table, each with its
 * reason. `scripts/check-operator-surface.ts` fails when a surface reaches around the table with
 * no entry here, and when an entry names a path that no longer exists, so this list only
 * shrinks. In CI it also fails when a leftover's issue is closed while its path is still here.
 * CONTRIBUTING.md ("Operator surface check") says how an entry gets on and off it.
 *
 * Each surface's writes come from its writers exports (`READER_SURFACES` in the check): the
 * server's `routeWriters`, the CLI's `cliWriters` and `cliHostWriters`, the chat host's
 * `chatWriters`. Which modules hold the store as a reader, and which keep the full host
 * because they run the engine in-process, is that same table's.
 */

/**
 * Why a path is not on the table yet. `outOfScope`: the operator-operations lane rule (#7511)
 * keeps it off the table. `leftover`: an open issue moves it onto the table, or removes it.
 */
export type OperatorSurfaceReason =
  | {
      outOfScope:
        | 'install-config'
        | 'reads'
        | 'internal-engine'
        | 'chat-transport'
        | 'workflow-event-emit';
    }
  | { leftover: number };

export type OperatorSurfacePath = (
  | {
      /** A surface `file` imports `module`, a module the check protects, at runtime. */
      kind: 'import';
      file: string;
      module: string;
    }
  | {
      /** A named writer: a key of `surface`'s writers export (`READER_SURFACES`). */
      kind: 'writer';
      surface: SurfaceName;
      name: string;
    }
  | {
      /** A non-GET API route the Web client calls that the table does not generate. */
      kind: 'web';
      method: 'post' | 'put' | 'patch' | 'delete';
      path: string;
    }
) & { reason: OperatorSurfaceReason };

const INSTALL_CONFIG = { outOfScope: 'install-config' } as const;
const CHAT_TRANSPORT = { outOfScope: 'chat-transport' } as const;
const READS = { outOfScope: 'reads' } as const;
/** #7808: starting a run moves onto the table; the chat dispatch's starts remain. */
const RUN_START = { leftover: 7808 } as const;
/** #7818: `archon workflow run` records its start through `runStart`. */
const CLI_RUN_START = { leftover: 7818 } as const;
const INTERNAL_ENGINE = { outOfScope: 'internal-engine' } as const;
const EVENT_EMIT = { outOfScope: 'workflow-event-emit' } as const;
/** #7843: `archon update` holds the install through the hold operations. */
const UPDATE_HOLD = { leftover: 7843 } as const;
/** #7844: a forge call's item records go through the item operations. */
const FORGE_ITEM_RECORDS = { leftover: 7844 } as const;
/** #7853: trigger withdraw and recover-preparation become operations on the table. */
const TRIGGER_REPAIR = { leftover: 7853 } as const;
/** #7845: moving a project to another path becomes a project operation (chat's /update-project). */
const PROJECT_MOVE = { leftover: 7845 } as const;

export const operatorSurfacePaths: readonly OperatorSurfacePath[] = [
  // The OS timer's backup job: the engine on a schedule the operator set up once. It takes its
  // backup with the code `backupCreate` runs, and prunes only its own backups.
  {
    kind: 'import',
    file: 'packages/cli/src/commands/home-backup-job.ts',
    module: 'packages/core/src/operations/home-backup.ts',
    reason: INTERNAL_ENGINE,
  },

  // Server route writes, by writer.
  { kind: 'writer', surface: 'server', name: 'setProjectEnvVar', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'server', name: 'deleteProjectEnvVar', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'server', name: 'getOrCreateConversation', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'server', name: 'setConversationTitle', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'server', name: 'generateConversationTitle', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'server', name: 'deleteConversation', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'server', name: 'addMessage', reason: CHAT_TRANSPORT },
  // Resolving who a Web request comes from creates their user on first sight.
  { kind: 'writer', surface: 'server', name: 'findOrCreateWebUser', reason: INTERNAL_ENGINE },
  { kind: 'writer', surface: 'server', name: 'setUserTiers', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'server', name: 'setUserAliases', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'server', name: 'setUserDefault', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'server', name: 'updateGlobalConfig', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'server', name: 'persistProviderApiKey', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'server', name: 'removeCredential', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'server', name: 'startProviderOAuth', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'server', name: 'persistGithubConnection', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'server', name: 'deleteUserGithubToken', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'server', name: 'subscribeWebPush', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'server', name: 'deleteWebPushSubscription', reason: INSTALL_CONFIG },

  // `workflow run` starts its run on the engine in this process, on the full host its route builds.
  {
    kind: 'import',
    file: 'packages/cli/src/routes/workflow-run.ts',
    module: 'packages/cli/src/utils/workflow-host.ts',
    reason: CLI_RUN_START,
  },

  // CLI writes, by writer.
  // Resolving who a CLI identity is creates its user on first sight, as a run start does.
  { kind: 'writer', surface: 'cli', name: 'findOrCreateCliUser', reason: INTERNAL_ENGINE },
  { kind: 'writer', surface: 'cli', name: 'cliRunAsUser', reason: INTERNAL_ENGINE },
  // The lane rule (#7511) covers runs, items, triggers, holds, projects and isolation: not users.
  { kind: 'writer', surface: 'cli', name: 'setUserRole', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'linkPlatformIdentity', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'updateGlobalConfig', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'setUserTiers', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'setUserAliases', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'setUserDefault', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'persistProviderApiKey', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'removeCredential', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'importSetupToken', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'startProviderOAuth', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'pollProviderOAuth', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'connectGithub', reason: INSTALL_CONFIG },
  // `archon state`: a run's own data channel, and the documents an operator keeps beside it.
  { kind: 'writer', surface: 'cli', name: 'putStateDocument', reason: INTERNAL_ENGINE },
  { kind: 'writer', surface: 'cli', name: 'patchStateDocument', reason: INTERNAL_ENGINE },
  { kind: 'writer', surface: 'cli', name: 'deleteStateDocument', reason: INTERNAL_ENGINE },
  { kind: 'writer', surface: 'cli', name: 'claimStateDocument', reason: INTERNAL_ENGINE },
  // `workflow event emit`, and what a run's nodes record on it: notices, forge call audits.
  { kind: 'writer', surface: 'cli', name: 'persistWorkflowEvent', reason: EVENT_EMIT },
  { kind: 'writer', surface: 'cli', name: 'createWorkflowEvent', reason: EVENT_EMIT },
  { kind: 'writer', surface: 'cli', name: 'emitWorkflowNotice', reason: EVENT_EMIT },
  // `archon state` on an unregistered repository registers it, as a first run there does.
  { kind: 'writer', surface: 'cli', name: 'registerRepository', reason: INTERNAL_ENGINE },
  { kind: 'writer', surface: 'cli', name: 'recordItemChange', reason: FORGE_ITEM_RECORDS },
  { kind: 'writer', surface: 'cli', name: 'recordForgeMerge', reason: FORGE_ITEM_RECORDS },
  { kind: 'writer', surface: 'cli', name: 'withdrawQueuedStart', reason: TRIGGER_REPAIR },
  { kind: 'writer', surface: 'cli', name: 'resetTriggerPreparation', reason: TRIGGER_REPAIR },
  { kind: 'writer', surface: 'cli', name: 'setInstallHold', reason: UPDATE_HOLD },
  { kind: 'writer', surface: 'cli', name: 'withdrawInstallHold', reason: UPDATE_HOLD },

  // The chat host's run start: its dispatch builds the full store to start, resume or detach a run.
  ...[
    'detached-run.ts',
    'launch.ts',
    'owned-dispatch.ts',
    'resume.ts',
    'scope.ts',
    'source.ts',
  ].map(
    (file): OperatorSurfacePath => ({
      kind: 'import',
      file: `packages/core/src/orchestrator/dispatch/${file}`,
      module: 'packages/core/src/workflows/store-adapter.ts',
      reason: RUN_START,
    })
  ),
  // A chat dispatch that finds the run it names resumable resumes it instead of starting one.
  {
    kind: 'import',
    file: 'packages/core/src/orchestrator/dispatch/request.ts',
    module: 'packages/core/src/workflows/sql-host.ts',
    reason: RUN_START,
  },

  // Chat host writes, by writer.
  { kind: 'writer', surface: 'chat', name: 'getOrCreateConversation', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'updateConversation', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'touchConversation', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'bindConversationCheckout', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'selectConversationProject', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'detachConversationProject', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'addMessage', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'updateSession', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'transitionSession', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'deactivateSession', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'repairProjectRegistration', reason: PROJECT_MOVE },
  { kind: 'writer', surface: 'chat', name: 'updateProject', reason: PROJECT_MOVE },

  // Web client calls, by route.
  { kind: 'web', method: 'post', path: '/api/conversations', reason: CHAT_TRANSPORT },
  { kind: 'web', method: 'post', path: '/api/conversations/{id}/message', reason: CHAT_TRANSPORT },
  { kind: 'web', method: 'post', path: '/api/conversations/{id}/cancel', reason: CHAT_TRANSPORT },
  // Inspects a checkout's base branch before registering it; writes nothing.
  { kind: 'web', method: 'post', path: '/api/codebases/base-branch', reason: READS },
  { kind: 'web', method: 'put', path: '/api/codebases/{id}/env', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'delete', path: '/api/codebases/{id}/env/{key}', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'post', path: '/api/auth/github/device/start', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'post', path: '/api/auth/github/device/poll', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'delete', path: '/api/auth/github', reason: INSTALL_CONFIG },
  {
    kind: 'web',
    method: 'post',
    path: '/api/auth/providers/{provider}/oauth/start',
    reason: INSTALL_CONFIG,
  },
  {
    kind: 'web',
    method: 'post',
    path: '/api/auth/providers/{provider}/oauth/poll',
    reason: INSTALL_CONFIG,
  },
  {
    kind: 'web',
    method: 'put',
    path: '/api/auth/providers/{provider}/{name}',
    reason: INSTALL_CONFIG,
  },
  {
    kind: 'web',
    method: 'delete',
    path: '/api/auth/providers/{provider}/{name}',
    reason: INSTALL_CONFIG,
  },
  // Checks that a provider's credential works; writes nothing.
  { kind: 'web', method: 'post', path: '/api/providers/{id}/credential-check', reason: READS },
  { kind: 'web', method: 'patch', path: '/api/config/assistants', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'patch', path: '/api/config/tiers', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'patch', path: '/api/config/aliases', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'patch', path: '/api/auth/me/ai-prefs/tiers', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'patch', path: '/api/auth/me/ai-prefs/aliases', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'patch', path: '/api/auth/me/ai-prefs/default', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'post', path: '/api/web-push/subscriptions', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'delete', path: '/api/web-push/subscriptions', reason: INSTALL_CONFIG },
];
