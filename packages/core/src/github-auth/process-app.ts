/** This process's GitHub App provider: registered once, and shared by everything that acts as the App. */
import { loadGlobalConfig } from '../config/config-loader';
import { createGitHubAppAuthProvider } from './auth';
import { loadGitHubAppConfig } from './config';
import { githubAppForgeCredential } from './forge-credential';
import { tokenReachFor } from './token-reach';
import type { IGitHubAppAuthProvider } from './types';

/** One provider cache per process, shared by workflow execution and server adapters. */
let registeredGitHubAppAuthProvider: IGitHubAppAuthProvider | null = null;

export function registerGitHubAppAuthProvider(provider: IGitHubAppAuthProvider | null): void {
  registeredGitHubAppAuthProvider = provider;
}

/** This process's GitHub App provider, or null when the engine runs without App auth. */
export function registeredGitHubAppAuth(): IGitHubAppAuthProvider | null {
  return registeredGitHubAppAuthProvider;
}

export function initializeWorkflowGitHubAppAuth(
  env: NodeJS.ProcessEnv = process.env
): IGitHubAppAuthProvider | null {
  if (registeredGitHubAppAuthProvider) return registeredGitHubAppAuthProvider;
  const config = loadGitHubAppConfig(env);
  if (!config) return null;
  // Looked up on every mint in the process's loaded global config.
  const provider = createGitHubAppAuthProvider(config, async projectKey =>
    tokenReachFor((await loadGlobalConfig()).githubApp, projectKey)
  );
  registerGitHubAppAuthProvider(provider);
  return provider;
}

/**
 * This install's GitHub App, for the forge calls a host makes outside a run. It brings the App
 * up on first use, so a command that never needs the App does not fail on bad App settings.
 */
export const hostGitHubApp = githubAppForgeCredential(() => initializeWorkflowGitHubAppAuth());
