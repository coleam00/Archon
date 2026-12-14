import type { ChatActor } from '@archon/chat-contract';
import type {
  AttentionAnswerer,
  AttentionAnsweringRun,
} from '@archon/workflows/schemas/workflow-run';
import { z } from 'zod';
import type { UserRole } from '../schemas/user';

/**
 * Who acts on a run. `declared` is the name an operator-side answerer gave for itself
 * (`--as`): a claim recorded with an answer, which nothing checks and authorization
 * never reads. `fromRun` is the run and node the operator-side call was made from, which
 * the surface reads from the identity the engine put in the node's environment, never
 * from the caller's request. `unresolved` names a user whose record could not be read: it
 * may act on nothing, like `unidentified`, but its user's settings are unknown, not absent.
 */
export type RunActor =
  | { kind: 'operator'; declared?: string; fromRun?: AttentionAnsweringRun }
  | ChatActor
  | { kind: 'unresolved'; error: Error };

/**
 * Who may start a run or a chat turn: a known user, or nobody by design. An `unresolved`
 * actor may not, because work started without its user would run on the install's own
 * provider login. Only {@link requireStartActor} turns a `RunActor` into one.
 */
export type StartActor = Exclude<RunActor, { kind: 'unresolved' }>;

/** The user a start would run as could not be looked up. The message is shown as is. */
export class UserLookupFailedError extends Error {
  constructor(cause: Error) {
    super(
      'Archon could not identify the user this would run as, so nothing was started. ' +
        'Check the database with `archon doctor`, then try again.',
      { cause }
    );
    this.name = 'UserLookupFailedError';
  }
}

export function requireStartActor(actor: RunActor): StartActor {
  if (actor.kind === 'unresolved') throw new UserLookupFailedError(actor.error);
  return actor;
}

/** The user a start or chat turn by `actor` executes as; undefined when it has none. */
export function executionUserIdOf(actor: StartActor): string | undefined {
  return actor.kind === 'user' ? actor.userId : undefined;
}

/** Who an answer by `actor` is recorded as coming from, when the actor says. */
export function answererOf(actor: RunActor): AttentionAnswerer | undefined {
  switch (actor.kind) {
    case 'operator':
      return actor.declared === undefined ? undefined : { declared: actor.declared };
    case 'user':
      return { userId: actor.userId };
    case 'unidentified':
    case 'unresolved':
      return undefined;
  }
}

export const RUN_ACTIONS = [
  'approve',
  'reject',
  'respond',
  'cancel',
  'pause',
  'abandon',
  'resume',
  'signal',
] as const;

export type RunAction = (typeof RUN_ACTIONS)[number];

export function authorizeRunAction(
  actor: RunActor,
  starterUserId: string | null,
  actorRole: UserRole | undefined
): boolean {
  return (
    actor.kind === 'operator' ||
    (actor.kind === 'user' && (actorRole === 'admin' || actor.userId === starterUserId))
  );
}

export class RunActionForbiddenError extends Error {
  constructor(
    readonly action: RunAction,
    starterUserId: string | null | undefined,
    verb: string = action === 'respond' ? 'respond to' : action
  ) {
    super(
      (starterUserId === null
        ? `This run has no recorded starter; only an admin can ${verb} it.`
        : `Only the user who started this run or an admin can ${verb} it.`) +
        ' An operator can grant admin with `archon user role <user-id> admin`.'
    );
    this.name = 'RunActionForbiddenError';
  }
}

/**
 * The table form of {@link RunActionForbiddenError}: a run entry on the operator table returns
 * it where the engine's own check (`assertMayAct`) refused, and checks nothing a second time.
 */
export const notPermittedRefusalSchema = z.object({
  code: z.literal('not_permitted'),
  message: z.string(),
});
export type NotPermittedRefusal = z.infer<typeof notPermittedRefusalSchema>;

export function notPermittedRefusal(error: RunActionForbiddenError): NotPermittedRefusal {
  return { code: 'not_permitted', message: error.message };
}
