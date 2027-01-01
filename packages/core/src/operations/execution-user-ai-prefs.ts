import {
  readUserAiPrefs,
  type UserAiPrefsError,
  type UserAiPrefsLayer,
} from '@archon/workflows/base-ai-profile';
import { loadUserAiPrefs } from '@archon/workflows/run-preflight';
import type { IWorkflowHostStore } from '../workflows/host-store';
import { installOperatorId } from './operator-identity';
import { executionUserIdOf, type RunActor } from './run-authorization';

/**
 * The preferences a check that starts nothing (validate, dry run) resolves models with: the
 * user's own, and for the operator those of the user a CLI start on this machine runs as
 * (`installOperatorId`). It is a read, so an identity with no user yet has none and gets no user
 * row. It takes an actor whose lookup failed, and then reports only what needs the preferences.
 */
export async function readActorAiPrefs<Prefs extends UserAiPrefsLayer>(
  deps: {
    /** Absent on a store that keeps no preferences. */
    getUserAiPrefs?: (userId: string) => Promise<Prefs>;
    users: Pick<IWorkflowHostStore['users'], 'findUserByPlatformIdentity'>;
  },
  actor: RunActor
): Promise<Partial<Prefs> | UserAiPrefsError> {
  const { getUserAiPrefs, users } = deps;
  if (getUserAiPrefs === undefined) return {};
  if (actor.kind === 'unresolved') return readUserAiPrefs<Prefs>(() => Promise.reject(actor.error));
  if (actor.kind !== 'operator') return loadUserAiPrefs(deps, executionUserIdOf(actor));
  const operatorId = installOperatorId(process.env);
  if (operatorId === null) return {};
  return readUserAiPrefs<Partial<Prefs>>(async () => {
    const user = await users.findUserByPlatformIdentity('cli', operatorId);
    return user === null ? {} : getUserAiPrefs(user.id);
  });
}
