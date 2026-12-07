import { readUserAiPrefs, type UserAiPrefsError } from '@archon/workflows/base-ai-profile';
import { requireUserAiPrefs, type UserAiPrefs } from '../db/user-ai-prefs-store';
import type { ExecutionUser } from './run-authorization';

/** The preferences a start or chat turn executes with, or why they cannot be used. */
export async function readExecutionUserAiPrefs({
  userId,
  userLookupError,
}: ExecutionUser): Promise<UserAiPrefs | UserAiPrefsError> {
  return readUserAiPrefs(async () => {
    if (userLookupError) throw userLookupError;
    return userId ? requireUserAiPrefs(userId) : {};
  });
}
