/**
 * Every write the server's routes and Web hosting make outside the operator table, one named
 * function each. A route holds the store only as a reader (`route-stores.ts`), so a write it
 * still makes is one of these, called by its name.
 *
 * This module is the one owner of that set. `scripts/check-operator-surface.ts` reads it: a
 * route or Web-hosting module that reaches a function wrapped here, or any other function of
 * `core/src/db` that writes, other than through `routeWriters` fails `bun run lint`, and each key needs its entry, with its reason, on
 * `scripts/operator-surface-paths.ts`. So keep this module to the writes alone: every value it
 * imports becomes one a route may not reach directly.
 */
import {
  deleteUserGithubToken,
  removeCredential,
  generateTitle,
  persistGithubConnection,
  persistProviderApiKey,
  startOAuth,
  updateGlobalConfig,
} from '@archon/core';
import * as conversationDb from '@archon/core/db/conversations';
import * as envVarDb from '@archon/core/db/env-vars';
import * as messageDb from '@archon/core/db/messages';
import * as userDb from '@archon/core/db/users';
import * as userAiPrefs from '@archon/core/db/user-ai-prefs-store';
import { deleteWebPushSubscription } from '@archon/core/db/web-push-subscriptions';
import { subscribeWebPush } from './web-push';

// Each writer calls through at call time, so a test's module mock of what it wraps applies.
export const routeWriters = {
  setProjectEnvVar: (...args: Parameters<typeof envVarDb.setCodebaseEnvVar>) =>
    envVarDb.setCodebaseEnvVar(...args),
  deleteProjectEnvVar: (...args: Parameters<typeof envVarDb.deleteCodebaseEnvVar>) =>
    envVarDb.deleteCodebaseEnvVar(...args),
  getOrCreateConversation: (...args: Parameters<typeof conversationDb.getOrCreateConversation>) =>
    conversationDb.getOrCreateConversation(...args),
  setConversationTitle: (...args: Parameters<typeof conversationDb.updateConversationTitle>) =>
    conversationDb.updateConversationTitle(...args),
  /** Generate a conversation's title from its first message and store it. */
  generateConversationTitle: (...args: Parameters<typeof generateTitle>) => generateTitle(...args),
  deleteConversation: (...args: Parameters<typeof conversationDb.softDeleteConversation>) =>
    conversationDb.softDeleteConversation(...args),
  addMessage: (...args: Parameters<typeof messageDb.addMessage>) => messageDb.addMessage(...args),
  /**
   * The user a Web identity names, created on its first request. The person's name, else their
   * email, is the display name; both only fill what the row lacks.
   */
  findOrCreateWebUser: (id: string, person: { name?: string; email?: string } = {}) =>
    userDb.findOrCreateUserByPlatformIdentity(
      'web',
      id,
      person.name || person.email || undefined,
      person.email || undefined
    ),
  setUserTiers: (...args: Parameters<typeof userAiPrefs.setUserTiers>) =>
    userAiPrefs.setUserTiers(...args),
  setUserAliases: (...args: Parameters<typeof userAiPrefs.setUserAliases>) =>
    userAiPrefs.setUserAliases(...args),
  setUserDefault: (...args: Parameters<typeof userAiPrefs.setUserDefault>) =>
    userAiPrefs.setUserDefault(...args),
  updateGlobalConfig: (...args: Parameters<typeof updateGlobalConfig>) =>
    updateGlobalConfig(...args),
  persistProviderApiKey: (...args: Parameters<typeof persistProviderApiKey>) =>
    persistProviderApiKey(...args),
  /** Remove a named AI credential of the install. */
  removeCredential: (...args: Parameters<typeof removeCredential>) => removeCredential(...args),
  /** Start a provider's OAuth login, which stores the credential once the login completes. */
  startProviderOAuth: (...args: Parameters<typeof startOAuth>) => startOAuth(...args),
  persistGithubConnection: (...args: Parameters<typeof persistGithubConnection>) =>
    persistGithubConnection(...args),
  deleteUserGithubToken: (...args: Parameters<typeof deleteUserGithubToken>) =>
    deleteUserGithubToken(...args),
  subscribeWebPush: (...args: Parameters<typeof subscribeWebPush>) => subscribeWebPush(...args),
  deleteWebPushSubscription: (...args: Parameters<typeof deleteWebPushSubscription>) =>
    deleteWebPushSubscription(...args),
};
