import {
  readUserAiPrefs,
  type UserAiPrefsError,
  type UserAiPrefsLayer,
} from '@archon/workflows/base-ai-profile';
import { loadUserAiPrefs } from '@archon/workflows/run-preflight';
import { executionUserIdOf, type RunActor } from './run-authorization';

/**
 * The preferences a check that starts nothing (validate, dry run) resolves models with. It
 * takes an actor whose lookup failed, and then reports only what needs the preferences.
 */
export async function readActorAiPrefs<Prefs extends UserAiPrefsLayer>(
  deps: { getUserAiPrefs?: (userId: string) => Promise<Prefs> },
  actor: RunActor
): Promise<Partial<Prefs> | UserAiPrefsError> {
  return actor.kind === 'unresolved'
    ? readUserAiPrefs<Prefs>(() => Promise.reject(actor.error))
    : loadUserAiPrefs(deps, executionUserIdOf(actor));
}
