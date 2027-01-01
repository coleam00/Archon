// Home and workspace paths
export {
  expandTilde,
  isDocker,
  isWSL,
  getWSLDistroName,
  getArchonHome,
  getArchonWorkspacesPath,
  isPathInside,
  isInsideArchonWorkspaces,
  ensureArchonWorkspacesPath,
  getArchonWorktreesPath,
  getArchonTempPath,
  getArchonConfigPath,
  getInstallManifestPath,
  getCredentialKeyPath,
  getArchonEnvPath,
  getRepoArchonEnvPath,
  getHomeWorkflowsPath,
  getHomeCommandsPath,
  getHomeScriptsPath,
  logArchonPaths,
  isInsideArchonHome,
  getWebDistDir,
  getServerDistDir,
} from './home-paths';
// Project and codebase paths
export {
  parseOwnerRepo,
  toSafeNameSegment,
  resolveRepoProjectIdentity,
  getProjectRoot,
  getProjectSourcePath,
  getProjectWorktreesPath,
  sanitizeScopeSegment,
  resolveProjectStorageKey,
  ensureProjectStorage,
  storageKeyToRecord,
  getManagedSourcePath,
  getProjectStoragePaths,
  getStoragePathsForRoot,
  slugifyFolderName,
  getFolderProjectRoot,
  ensureFolderProjectStructure,
  ensureProjectStructure,
  createProjectSourceSymlink,
  ProjectSourceOccupiedError,
  projectKeyForStorageRoot,
  projectKeyForCodebase,
} from './project-paths';
export type {
  ProjectCheckoutIdentity,
  ProjectStorageIdentity,
  ProjectStorageKey,
  ProjectStoragePaths,
} from './project-paths';
// Run and artifact paths
export {
  getScopeArtifactsPath,
  resolveRunStorageRoot,
  getRunArtifactsDirForRoot,
  RUN_ARTIFACTS_ENGINE_SUBDIR,
  getRunScratchDir,
  isRunArtifactsEngineEntry,
  getRunLogPathForRoot,
  getRunWorkflowSourceDirForRoot,
} from './run-paths';
// Source checkout paths
export {
  getAppArchonBasePath,
  getBundledWorkflowsPath,
  validateAppDefaultsPaths,
  getSourceWebDistDir,
  getSourceServerEntry,
  getSourceProviderEntry,
} from './source-tree-paths';
// Command and workflow markdown discovery
export {
  getCommandFolderSearchPaths,
  getWorkflowFolderSearchPaths,
  findMarkdownFilesRecursive,
  findCommandFiles,
} from './markdown-discovery';

// Detached workflow install identity

// Env loader
export { loadArchonEnv, isVerboseBoot, getPluginsPath, getArchonEnvNames } from './env-loader';

// Logger
export {
  createLogger,
  setLogLevel,
  getLogLevel,
  setLogDestination,
  setLogSink,
  rootLogger,
} from './logger';
export type { Logger, LogLevel } from './logger';

// Build-time constants (substituted at compile time by scripts/compile-archon.ts)
export {
  BUNDLED_IS_BINARY,
  BUNDLED_VERSION,
  BUNDLED_GIT_COMMIT,
  BUNDLED_WEB_DIST_SHA256,
  BUNDLED_SERVER_SHA256,
} from './bundled-build';

// Compiled CLI discovery manifest
export { refreshCompiledInstallManifest } from './install-manifest';
export type { InstallManifest } from './install-manifest';

// Update check
export {
  checkForUpdate,
  getCachedUpdateCheck,
  takeCachedUpdateNotice,
  isNewerVersion,
  parseLatestRelease,
} from './update-check';
export type { UpdateCheckResult } from './update-check';

// Tier notice (one-time CLI notice for unconfigured tier-keyword workflows)
export { readTierNoticeState, markTierNoticeShown } from './tier-notice';
export type { TierNoticeState } from './tier-notice';

// Anonymous telemetry
export {
  captureWorkflowInvoked,
  captureArchonStarted,
  captureArchonActive,
  captureChatTurn,
  captureWorkflowNoMatch,
  captureCodebaseRegistered,
  captureWorkflowTerminal,
} from './telemetry';
export {
  WORKFLOW_TERMINAL_EVENT_TYPE,
  classifyWorkflowForTelemetry,
  TELEMETRY_SCHEMA_VERSION,
} from './telemetry-events';
export type {
  WorkflowInvokedProperties,
  ArchonStartedProperties,
  ArchonStoreKind,
  ChatTurnProperties,
  TelemetryUsageProperties,
  DeploymentShapeProperties,
  WorkflowTerminalProperties,
  WorkflowShapeProperties,
  WorkflowAncestryProperties,
  PromptCharsBucket,
  WorkflowCancelReason,
  WorkflowExitReason,
  WorkflowErrorClass,
  WorkflowNodeType,
  WorkflowTelemetrySource,
} from './telemetry-events';
export { isTelemetryDisabled, getTelemetryStatus, resetTelemetryId } from './telemetry-consent';
export type { TelemetryStatus, TelemetryDisabledReason } from './telemetry-consent';
export { shutdownTelemetry } from './telemetry-transport';
