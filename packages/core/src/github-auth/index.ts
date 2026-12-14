/**
 * Public surface for the GitHub App auth module.
 */
export { createGitHubAppAuthProvider } from './auth';
export { AppNotInstalledError, AppPrivateKeyError, OutsideTokenReachError } from './errors';
export { installCredentialHelper } from './credential-helper-install';
export type { IGitHubAppAuthProvider, TokenProject } from './types';
export { loadGitHubAppConfig, resolveGitHubTokenFromEnv } from './config';

// Per-user device flow
export { isPerUserGitHubEnabled, loadDeviceFlowConfig } from './config';
export { connectGithubForUser, persistGithubConnection } from './connect-service';
export { startDeviceFlow, pollDeviceFlowOnce, DeviceFlowError } from './device-flow';

import type { IGitHubAppAuthProvider } from './types';

/**
 * Discriminated union consumed by GitHubAdapter at construction time. The
 * adapter narrows on `kind` rather than runtime feature detection so the
 * compiler enforces every callsite handles both modes.
 */
export type GitHubAuth =
  | { kind: 'pat'; token: string }
  | { kind: 'app'; provider: IGitHubAppAuthProvider };
