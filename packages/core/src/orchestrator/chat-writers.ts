/**
 * Every write the chat host makes outside the operator table, one named function each: the
 * conversation, message and session records chat keeps. An operator operation, a run's start
 * and its resume among them, goes through the operator table.
 *
 * This module is the one owner of that set. `scripts/check-operator-surface.ts` reads it: an
 * orchestrator module or chat command that reaches a function wrapped here other than through
 * `chatWriters` fails `bun run lint`, and each key needs its entry, with its reason, on
 * `scripts/operator-surface-paths.ts`. So keep this module to the writes alone: every value it
 * imports becomes one those modules may not reach directly.
 */
import * as conversationDb from '../db/conversations';
import * as messageDb from '../db/messages';
import * as sessionDb from '../db/sessions';
import { safeDeactivateSession } from '../state/session-transitions';

// Each writer calls through at call time, so a test's module mock of what it wraps applies.
export const chatWriters = {
  getOrCreateConversation: (...args: Parameters<typeof conversationDb.getOrCreateConversation>) =>
    conversationDb.getOrCreateConversation(...args),
  updateConversation: (...args: Parameters<typeof conversationDb.updateConversation>) =>
    conversationDb.updateConversation(...args),
  touchConversation: (...args: Parameters<typeof conversationDb.touchConversation>) =>
    conversationDb.touchConversation(...args),
  selectConversationProject: (
    ...args: Parameters<typeof conversationDb.selectConversationProject>
  ) => conversationDb.selectConversationProject(...args),
  detachConversationProject: (
    ...args: Parameters<typeof conversationDb.detachConversationProject>
  ) => conversationDb.detachConversationProject(...args),
  addMessage: (...args: Parameters<typeof messageDb.addMessage>) => messageDb.addMessage(...args),
  updateSession: (...args: Parameters<typeof sessionDb.updateSession>) =>
    sessionDb.updateSession(...args),
  transitionSession: (...args: Parameters<typeof sessionDb.transitionSession>) =>
    sessionDb.transitionSession(...args),
  deactivateSession: (...args: Parameters<typeof safeDeactivateSession>) =>
    safeDeactivateSession(...args),
};
