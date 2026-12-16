/**
 * @archon/core - Shared business logic for Archon: database operations (SQLite/PostgreSQL),
 * orchestration, the workflow store adapter and utilities.
 */

export { isEffortRung, type EffortRung } from './effort';

// =============================================================================
// Types
// =============================================================================
export {
  ConversationNotFoundError,
  type Conversation,
  type HandleMessageContext,
  type AttachedFile,
  type Codebase,
  type IPlatformAdapter,
  type MessageMetadata,
  type User,
  type IdentityPlatform,
} from './types';

// =============================================================================
// Database
// =============================================================================
export {
  pool,
  getDatabaseType,
  getDbNotificationListener,
  getSchemaVersion,
} from './db/connection';
export type { SchemaVersionInfo } from './db/schema-version';

// Namespaced db modules for explicit access
export * as conversationDb from './db/conversations';
export * as codebaseDb from './db/codebases';
export * as sessionDb from './db/sessions';
export * as isolationEnvDb from './db/isolation-environments';
export * as workflowDb from './db/workflows';
export * as messageDb from './db/messages';
export * as userDb from './db/users';

// =============================================================================
// Workflows
// =============================================================================

// Store adapter (bridges core DB to @archon/workflows IWorkflowStore)
export {
  createWorkflowStore,
  createWorkflowDeps,
  initializeWorkflowGitHubAppAuth,
} from './workflows/store-adapter';

// Workflow Events DB
export * as workflowEventDb from './db/workflow-events';

// =============================================================================
// Operations (shared business logic for CLI and command-handler)
// =============================================================================
export * as workflowOperations from './operations/workflow-operations';

// =============================================================================
// Orchestrator
// =============================================================================
export { handleMessage } from './orchestrator/orchestrator-agent';
export { resolveTitleRequest } from './orchestrator/chat-request';

// =============================================================================
// Handlers
// =============================================================================
export {
  cloneRepository,
  registerRepository,
  registerFolder,
  inspectProjectBaseBranch,
  ProjectRegistrationError,
  type CloneOptions,
  type ProjectBaseBranchInspection,
} from './handlers/sql-registration';

// =============================================================================
// Config
// =============================================================================
export { type GlobalConfig, type MergedConfig } from './config/config-types';

export {
  loadRepoConfig,
  loadConfig,
  clearConfigCache,
  logConfig,
  toSafeConfig,
  updateGlobalConfig,
  type TiersPatch,
  type AliasesPatch,
} from './config/config-loader';

// =============================================================================
// Services
// =============================================================================
export {
  startCleanupScheduler,
  stopCleanupScheduler,
  onConversationClosed,
} from './services/cleanup-service';

// =============================================================================
// Utils
// =============================================================================

// Conversation lock
export { ConversationLockManager, type ConversationLockSnapshot } from './utils/conversation-lock';

// Webhook delivery dedup
export { DeliveryDeduplicator } from './utils/delivery-dedup';

// Error formatting
export { classifyAndFormatError } from './utils/error-formatter';
export { toError } from './utils/error';

// GitHub App auth
export {
  createGitHubAppAuthProvider,
  loadGitHubAppConfig,
  AppNotInstalledError,
  AppPrivateKeyError,
  type IGitHubAppAuthProvider,
  type TokenProject,
  type GitHubAuth,
  isPerUserGitHubEnabled,
  loadDeviceFlowConfig,
  resolveGitHubTokenFromEnv,
  connectGithubForUser,
  persistGithubConnection,
  startDeviceFlow,
  pollDeviceFlowOnce,
  DeviceFlowError,
} from './github-auth';

// Per-user GitHub token store
export {
  getUserGithubTokenRecord,
  getDecryptedAccessToken,
  deleteUserGithubToken,
} from './db/user-github-token-store';
export { GithubIdentityConflictError } from './db/users';

// Named AI-provider credentials (#6520)
export {
  assertProviderKeysKeyAtBoot,
  LEGACY_VENDOR_ALIASES,
  normalizeCredentialVendor,
  listConnectableVendors,
  isConnectableVendor,
  buildAgentCredentialMatrix,
  persistProviderApiKey,
  InvalidProviderKeyError,
  credentialNameError,
  SUBSCRIPTION_PROVIDERS,
  startOAuth,
  pollOAuth,
  type AgentCredentialStatus,
  type AgentCredentialMatrixEntry,
  type AgentReadiness,
} from './credentials';
export {
  listCredentials,
  removeCredential,
  getCredentialStatus,
  listDefaults,
  type NamedCredential,
  type CredentialDefault,
} from './db/named-credentials';
export { credentialUseCommand } from './operations/operator-declarations/credential';
export {
  selectCredential,
  installCredentialKinds,
  type CredentialSelection,
} from './credentials/selection';
export {
  getUserAiPrefs,
  setUserTiers,
  setUserAliases,
  setUserDefault,
  type UserAiPrefs,
} from './db/user-ai-prefs-store';
export type { DroppedUserAiPrefs } from './schemas/dropped-user-ai-prefs';

// Port allocation
export { getPort } from './utils/port-allocation';

export type { RunActor, StartActor } from './operations/run-authorization';

export { processProviderRegistration } from './providers/process-registration';

export { generateTitle } from './services/title-credential';
