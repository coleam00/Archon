/**
 * Every write the chat host makes outside the operator table and outside a run's start, one
 * named function each: the conversation, message and session records chat keeps, and the
 * project moves `/update-project` makes. An operator operation goes through the
 * operator table (the operation tools); a run's start through the dispatch's run-start files.
 *
 * This module is the one owner of that set. `scripts/check-operator-surface.ts` reads it: an
 * orchestrator module that reaches a function wrapped here other than through `chatWriters`
 * fails `bun run lint`, and each key needs its entry, with its reason, on
 * `scripts/operator-surface-paths.ts`. So keep this module to the writes alone: every value it
 * imports becomes one an orchestrator module may not reach directly.
 */
import * as codebaseDb from '../db/codebases';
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
  bindConversationCheckout: (...args: Parameters<typeof conversationDb.bindConversationCheckout>) =>
    conversationDb.bindConversationCheckout(...args),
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
  /** `/update-project` over a row an older version stored with a relative path. */
  repairProjectRegistration: (...args: Parameters<typeof codebaseDb.repairCodebaseRegistration>) =>
    codebaseDb.repairCodebaseRegistration(...args),
  /** `/update-project`: move a project to another path. */
  updateProject: (...args: Parameters<typeof codebaseDb.updateCodebase>) =>
    codebaseDb.updateCodebase(...args),
};
