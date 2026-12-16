/**
 * The direct paths to operator behaviour that remain outside the operator table, each with its
 * reason. `scripts/check-operator-surface.ts` fails when a surface reaches around the table with
 * no entry here, and when an entry names a path that no longer exists, so this list only
 * shrinks. In CI it also fails when a leftover's issue is closed while its path is still here.
 * CONTRIBUTING.md ("Operator surface check") says how an entry gets on and off it.
 *
 * It lists only what the check can see. CLI commands and the chat host still hold the full
 * store; their direct store writes (`archon state`, `isolation complete` #7806, CLI and chat run
 * start #7808, `tracker release` and `ai capacity release` #7809, `workflow cleanup` #7810,
 * `workflow event emit`, run ownership leases, `forge-merge-record`, `workflow-detach`,
 * `update-deps`) are neither detected nor listed until #7813 gives them named writers.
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
      /** A named route writer: a key of `routeWriters` in the server's `services/route-writers.ts`. */
      kind: 'writer';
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
/** #7805: ending a stalled turn and resetting node sessions move onto the table. */
const RUN_TURN_AND_SESSIONS = { leftover: 7805 } as const;
/** #7807: registering and renaming a project move onto the table. */
const PROJECT_REGISTER_RENAME = { leftover: 7807 } as const;
/** #7808: starting a run moves onto the table, on every surface. */
const RUN_START = { leftover: 7808 } as const;

export const operatorSurfacePaths: readonly OperatorSurfacePath[] = [
  // The OS-timer backup calls the backup operation's internals instead of its table entry.
  {
    kind: 'import',
    file: 'packages/cli/src/commands/home-backup-schedule.ts',
    module: 'packages/core/src/operations/home-backup.ts',
    reason: { leftover: 7826 },
  },

  // Server route writes, by writer.
  { kind: 'writer', name: 'cloneProject', reason: PROJECT_REGISTER_RENAME },
  { kind: 'writer', name: 'registerLocalProject', reason: PROJECT_REGISTER_RENAME },
  { kind: 'writer', name: 'renameProject', reason: PROJECT_REGISTER_RENAME },
  { kind: 'writer', name: 'setProjectEnvVar', reason: INSTALL_CONFIG },
  { kind: 'writer', name: 'deleteProjectEnvVar', reason: INSTALL_CONFIG },
  { kind: 'writer', name: 'getOrCreateConversation', reason: CHAT_TRANSPORT },
  { kind: 'writer', name: 'setConversationTitle', reason: CHAT_TRANSPORT },
  { kind: 'writer', name: 'generateConversationTitle', reason: CHAT_TRANSPORT },
  { kind: 'writer', name: 'deleteConversation', reason: CHAT_TRANSPORT },
  { kind: 'writer', name: 'addMessage', reason: CHAT_TRANSPORT },
  // Resolving who a Web request comes from creates their user on first sight.
  { kind: 'writer', name: 'findOrCreateWebUser', reason: { outOfScope: 'internal-engine' } },
  { kind: 'writer', name: 'requestEndTurn', reason: RUN_TURN_AND_SESSIONS },
  { kind: 'writer', name: 'resetWorkflowNodeSessions', reason: RUN_TURN_AND_SESSIONS },
  { kind: 'writer', name: 'setUserTiers', reason: INSTALL_CONFIG },
  { kind: 'writer', name: 'setUserAliases', reason: INSTALL_CONFIG },
  { kind: 'writer', name: 'setUserDefault', reason: INSTALL_CONFIG },
  { kind: 'writer', name: 'updateGlobalConfig', reason: INSTALL_CONFIG },
  { kind: 'writer', name: 'persistProviderApiKey', reason: INSTALL_CONFIG },
  { kind: 'writer', name: 'deleteUserProviderKey', reason: INSTALL_CONFIG },
  { kind: 'writer', name: 'startProviderOAuth', reason: INSTALL_CONFIG },
  { kind: 'writer', name: 'persistGithubConnection', reason: INSTALL_CONFIG },
  { kind: 'writer', name: 'deleteUserGithubToken', reason: INSTALL_CONFIG },
  { kind: 'writer', name: 'subscribeWebPush', reason: INSTALL_CONFIG },
  { kind: 'writer', name: 'deleteWebPushSubscription', reason: INSTALL_CONFIG },

  // Web client calls, by route.
  { kind: 'web', method: 'post', path: '/api/conversations', reason: CHAT_TRANSPORT },
  { kind: 'web', method: 'delete', path: '/api/conversations/{id}', reason: CHAT_TRANSPORT },
  { kind: 'web', method: 'post', path: '/api/conversations/{id}/message', reason: CHAT_TRANSPORT },
  { kind: 'web', method: 'post', path: '/api/conversations/{id}/cancel', reason: CHAT_TRANSPORT },
  { kind: 'web', method: 'post', path: '/api/codebases', reason: PROJECT_REGISTER_RENAME },
  { kind: 'web', method: 'patch', path: '/api/codebases/{id}', reason: PROJECT_REGISTER_RENAME },
  // Inspects a checkout's base branch before registering it; writes nothing.
  { kind: 'web', method: 'post', path: '/api/codebases/base-branch', reason: READS },
  { kind: 'web', method: 'put', path: '/api/codebases/{id}/env', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'delete', path: '/api/codebases/{id}/env/{key}', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'post', path: '/api/workflows/{name}/run', reason: RUN_START },
  {
    kind: 'web',
    method: 'post',
    path: '/api/workflows/runs/{runId}/end-turn',
    reason: RUN_TURN_AND_SESSIONS,
  },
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
  { kind: 'web', method: 'put', path: '/api/auth/providers/{provider}', reason: INSTALL_CONFIG },
  { kind: 'web', method: 'delete', path: '/api/auth/providers/{provider}', reason: INSTALL_CONFIG },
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
