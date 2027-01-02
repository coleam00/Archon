import {
  readUserAiPrefs,
  type UserAiPrefsError,
  type UserAiPrefsLayer,
} from '@archon/workflows/base-ai-profile';
import type { IWorkflowHostStore } from '../workflows/host-store';
import { installOperatorId } from './operator-identity';
import { executionUserIdOf, type RunActor } from './run-authorization';

type FindUser = Pick<IWorkflowHostStore['users'], 'findUserByPlatformIdentity'>;

/**
 * The user a read by `actor` acts as: a user's own id, and for the operator the user a CLI start
 * on this machine runs as (`installOperatorId`). It is a read, so an identity with no user yet
 * gives none and gets no user row. An actor or a user that cannot be looked up throws: reading as
 * nobody could spend the shared credential for a user who has their own.
 */
export async function readActorUserId(
  users: FindUser,
  actor: RunActor
): Promise<string | undefined> {
  if (actor.kind === 'unresolved') throw actor.error;
  if (actor.kind !== 'operator') return executionUserIdOf(actor);
  const operatorId = installOperatorId(process.env);
  if (operatorId === null) return undefined;
  return (await users.findUserByPlatformIdentity('cli', operatorId))?.id;
}

/**
 * The preferences a check that starts nothing (validate, dry run, doctor) resolves models with:
 * those of the user the read acts as (`readActorUserId`). A lookup that failed is returned as the
 * unreadable preferences, so a check reports only what needs them.
 */
export async function readActorAiPrefs<Prefs extends UserAiPrefsLayer>(
  deps: {
    /** Absent on a store that keeps no preferences. */
    getUserAiPrefs?: (userId: string) => Promise<Prefs>;
    users: FindUser;
  },
  actor: RunActor
): Promise<Partial<Prefs> | UserAiPrefsError> {
  const { getUserAiPrefs, users } = deps;
  if (getUserAiPrefs === undefined) return {};
  return readUserAiPrefs<Partial<Prefs>>(async () => {
    const userId = await readActorUserId(users, actor);
    return userId === undefined ? {} : getUserAiPrefs(userId);
  });
}
