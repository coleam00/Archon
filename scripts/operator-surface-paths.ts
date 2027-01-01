import type { SurfaceName } from './check-operator-surface';

/**
 * The direct paths to operator behaviour that stay outside the operator table, each out of scope
 * under one lane rule (#7511). `scripts/check-operator-surface.ts` fails when a surface reaches
 * around the table with no entry here, and when an entry names a path that no longer exists. A
 * path that is an operator operation has no rule to list it under: it goes onto the table.
 * CONTRIBUTING.md ("Operator surface check") says how an entry gets on and off it.
 *
 * Each surface's writes come from its writers exports (`READER_SURFACES` in the check): the
 * server's `routeWriters`, the CLI's `cliWriters` and `cliHostWriters`, the chat host's
 * `chatWriters`. Which modules hold the store as a reader, and which keep the full host
 * because they run the engine in-process, is that same table's.
 */

/** The operator-operations lane rules (#7511) that keep a path off the table. */
export type OutOfScopeRule =
  /**
   * Install configuration: provider, plugin, ai login and prefs, credentials, pack bindings,
   * per-project env, global config, web push, and user role and user link (maintainer ruling,
   * 2026-12-16).
   */
  | 'install-config'
  /** Reads: the path writes nothing. */
  | 'reads'
  /** The engine acting for itself: identity resolution, state documents, scheduled backup. */
  | 'internal-engine'
  /** Chat transport: conversations, messages, sessions. */
  | 'chat-transport'
  /** `workflow event emit`: off the table until its consumer check (#7511, "Not now"). */
  | 'workflow-event-emit';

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
) & { reason: OutOfScopeRule };

const INSTALL_CONFIG = 'install-config';
const CHAT_TRANSPORT = 'chat-transport';
const READS = 'reads';
const INTERNAL_ENGINE = 'internal-engine';
const EVENT_EMIT = 'workflow-event-emit';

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

  // CLI writes, by writer.
  // Resolving who a CLI identity is creates its user on first sight, as a run start does.
  { kind: 'writer', surface: 'cli', name: 'findOrCreateCliUser', reason: INTERNAL_ENGINE },
  { kind: 'writer', surface: 'cli', name: 'cliRunAsUser', reason: INTERNAL_ENGINE },
  // User role and user link are install configuration (maintainer ruling, 2026-12-16).
  { kind: 'writer', surface: 'cli', name: 'setUserRole', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'linkPlatformIdentity', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'updateGlobalConfig', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'setUserTiers', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'setUserAliases', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'setUserDefault', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'persistProviderApiKey', reason: INSTALL_CONFIG },
  { kind: 'writer', surface: 'cli', name: 'removeCredential', reason: INSTALL_CONFIG },
  // `archon doctor` checks a stored AI credential by reading it, which saves a refreshed login.
  { kind: 'writer', surface: 'cli', name: 'getCredentialStatus', reason: INTERNAL_ENGINE },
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

  // Chat host writes, by writer.
  { kind: 'writer', surface: 'chat', name: 'getOrCreateConversation', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'updateConversation', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'touchConversation', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'selectConversationProject', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'detachConversationProject', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'addMessage', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'updateSession', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'transitionSession', reason: CHAT_TRANSPORT },
  { kind: 'writer', surface: 'chat', name: 'deactivateSession', reason: CHAT_TRANSPORT },
  // The credential a member's turn acts by, minted as it starts and revoked as it ends.
  { kind: 'writer', surface: 'chat', name: 'mintTurnCredential', reason: INTERNAL_ENGINE },
  { kind: 'writer', surface: 'chat', name: 'revokeTurnCredential', reason: INTERNAL_ENGINE },
  // Reading the AI credential a turn spends, which saves a refreshed login.
  { kind: 'writer', surface: 'chat', name: 'readCredential', reason: INTERNAL_ENGINE },
  { kind: 'writer', surface: 'chat', name: 'storedCredentialReader', reason: INTERNAL_ENGINE },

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
  { kind: 'web', method: 'post', path: '/api/plugins', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'patch', path: '/api/config/assistants', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'patch', path: '/api/config/tiers', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'patch', path: '/api/config/aliases', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'patch', path: '/api/auth/me/ai-prefs/tiers', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'patch', path: '/api/auth/me/ai-prefs/aliases', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'patch', path: '/api/auth/me/ai-prefs/default', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'post', path: '/api/web-push/subscriptions', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'delete', path: '/api/web-push/subscriptions', reason: INSTALL_CONFIG },
];
