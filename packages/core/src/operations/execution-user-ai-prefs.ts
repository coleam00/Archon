import type { UserAiPrefsError, UserAiPrefsLayer } from '@archon/workflows/base-ai-profile';
import { loadUserAiPrefs } from '@archon/workflows/run-preflight';
import { requireUserAiPrefs, type UserAiPrefs } from '../db/user-ai-prefs-store';
import type { ExecutionUser } from './run-authorization';

/** The preferences a start or chat turn executes with, or why they cannot be used. */
export function readExecutionUserAiPrefs({
  userId,
  userLookupError,
}: ExecutionUser): Promise<(UserAiPrefs & UserAiPrefsLayer) | UserAiPrefsError> {
  return loadUserAiPrefs({ getUserAiPrefs: requireUserAiPrefs }, userId, userLookupError);
}
