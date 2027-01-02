/**
 * The writes a CLI command makes outside the operator table without a workflow host, one named
 * function each: straight to the database, or to the install's configuration. The writes it
 * makes through its host are `cliHostWriters` (`cli-host-writers.ts`); an operator operation
 * goes through the table.
 *
 * This module and `cli-host-writers.ts` are the one owner of that set.
 * `scripts/check-operator-surface.ts` reads both: each key needs its entry, with its reason, on
 * `scripts/operator-surface-paths.ts`, and a command that reaches a function wrapped here, or any
 * other function of `core/src/db` that writes, other than through these writers fails `bun run lint`. So keep this module to the writes alone:
 * every value it imports becomes one a command may not reach directly.
 */
import {
  connectGithubForUser,
  getCredentialStatus,
  persistProviderApiKey,
  pollOAuth,
  removeCredential,
  setUserAliases,
  setUserDefault,
  setUserTiers,
  startOAuth,
  updateGlobalConfig,
} from '@archon/core';
import { persistAnthropicSetupToken } from '@archon/core/credentials/setup-token';
import * as userDb from '@archon/core/db/users';

// Each writer calls through at call time, so a test's module mock of what it wraps applies.
export const cliWriters = {
  /** The user a CLI identity names, created on first sight. */
  findOrCreateCliUser: (cliId: string) =>
    userDb.findOrCreateUserByPlatformIdentity('cli', cliId, cliId),
  setUserRole: (...args: Parameters<typeof userDb.setUserRole>) => userDb.setUserRole(...args),
  linkPlatformIdentity: (...args: Parameters<typeof userDb.linkPlatformIdentity>) =>
    userDb.linkPlatformIdentity(...args),
  updateGlobalConfig: (...args: Parameters<typeof updateGlobalConfig>) =>
    updateGlobalConfig(...args),
  setUserTiers: (...args: Parameters<typeof setUserTiers>) => setUserTiers(...args),
  setUserAliases: (...args: Parameters<typeof setUserAliases>) => setUserAliases(...args),
  setUserDefault: (...args: Parameters<typeof setUserDefault>) => setUserDefault(...args),
  persistProviderApiKey: (...args: Parameters<typeof persistProviderApiKey>) =>
    persistProviderApiKey(...args),
  removeCredential: (...args: Parameters<typeof removeCredential>) => removeCredential(...args),
  /** Checks a stored credential by reading it; an expired OAuth login is refreshed and saved. */
  getCredentialStatus: (...args: Parameters<typeof getCredentialStatus>) =>
    getCredentialStatus(...args),
  /** `archon ai login anthropic --token`: a setup token the vendor accepts, stored by name. */
  importSetupToken: (...args: Parameters<typeof persistAnthropicSetupToken>) =>
    persistAnthropicSetupToken(...args),
  /** Start a provider's OAuth login; `pollProviderOAuth` stores the credential once it completes. */
  startProviderOAuth: (...args: Parameters<typeof startOAuth>) => startOAuth(...args),
  pollProviderOAuth: (...args: Parameters<typeof pollOAuth>) => pollOAuth(...args),
  /** `archon auth github`: the device flow, which stores the user's GitHub tokens. */
  connectGithub: (...args: Parameters<typeof connectGithubForUser>) =>
    connectGithubForUser(...args),
};
