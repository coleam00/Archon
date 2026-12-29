import type { ChatActor } from '@archon/chat-contract';
import type { ItemActor } from '@archon/workflows/schemas/item-act';
import type { AttentionAnsweringRun } from '@archon/workflows/schemas/workflow-run';
import { z } from 'zod';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import type { ConversationVisibility } from '../db/conversation-visibility';
import { userRoleSchema, type User, type UserRole } from '../schemas/user';
import { toError } from '../utils/error';
import { PublicMessageError } from '../utils/public-message';
import { installOperatorName } from './operator-identity';

/**
 * Who acts on a run. `declared` is the operator's name as `attentionAnswererSchema` describes
 * it: an operator token's name, or the name given with `--as`. `proof: 'token'` says an
 * operator token the server looked up named it; only the server's actor resolution
 * (`resolveRunActor`) sets it, and a token always names its operator. Authorization never
 * reads the name or the proof: they are attribution (`answererOf`). `fromRun` is the run and node the operator-side call was
 * made from, which the surface reads from the identity the engine put in the node's
 * environment, never from the caller's request. `unresolved` names a user whose record could not be read: it
 * may act on nothing, like `unidentified`, but its user's settings are unknown, not absent.
 */
export type RunActor =
  | { kind: 'operator'; declared?: string; fromRun?: AttentionAnsweringRun }
  | { kind: 'operator'; declared: string; proof: 'token'; fromRun?: AttentionAnsweringRun }
  | ChatActor
  | { kind: 'unresolved'; error: Error };

/**
 * Who may start a run or a chat turn: a known user, or nobody by design. An `unresolved`
 * actor may not, because work started without its user would run on the install's own
 * provider login. Only {@link requireStartActor} turns a `RunActor` into one.
 */
export type StartActor = Exclude<RunActor, { kind: 'unresolved' }>;

/**
 * One target run's outcome when a batch stopped because a later caller lookup failed, in
 * start order: the run was applied (with its result), refused (with its refusal), or never
 * attempted. Surfaces hand it on as structured data instead of leaving callers to parse
 * the error text.
 */
export const userLookupBatchOutcomeSchema = z.discriminatedUnion('outcome', [
  z.object({
    runId: z.string(),
    outcome: z.literal('applied'),
    result: z.looseObject({ runId: z.string() }),
  }),
  z.object({
    runId: z.string(),
    outcome: z.literal('refused'),
    refusal: z.looseObject({ code: z.string(), message: z.string() }),
  }),
  z.object({ runId: z.string(), outcome: z.literal('not_attempted') }),
]);
export type UserLookupBatchOutcome = z.infer<typeof userLookupBatchOutcomeSchema>;

/** An unavailable identity or role lookup. The message is shown as is, also in public. */
export class UserLookupFailedError extends PublicMessageError {
  constructor(
    cause: Error,
    message = 'Archon could not identify the user this would run as, so nothing was started. ' +
      'Check the database with `archon doctor`, then try again.',
    /** For a batch that stopped partway: one outcome per target run, in start order. */
    readonly outcomes?: readonly UserLookupBatchOutcome[]
  ) {
    super(message, { cause, publicMessage: message });
    this.name = 'UserLookupFailedError';
  }
}

/** An unavailable user lookup is a failure, never a permission refusal. */
export function requireStartActor(actor: RunActor): StartActor {
  if (actor.kind === 'unresolved') throw new UserLookupFailedError(actor.error);
  return actor;
}

/**
 * The name a write an admin-only operation makes records as who made it (a hold, a
 * credential default): the operator by the name it declared (`--as`), else by its surface;
 * a user by id. The table let only the operator or an admin through, so the actor is known.
 */
export function recordedActorName(actor: RunActor, via: RecordSurface): string {
  const known = requireStartActor(actor);
  if (known.kind === 'user') return known.userId;
  return known.kind === 'operator' ? (known.declared ?? via) : via;
}

/** The user a start or chat turn by `actor` executes as; undefined when it has none. */
export function executionUserIdOf(actor: StartActor): string | undefined {
  return actor.kind === 'user' ? actor.userId : undefined;
}

/**
 * Who an answer, claim or item fact by `actor` is recorded as coming from, and how that name
 * was established. The operator with no declared name (the CLI without `--as`, HTTP without an
 * operator token on an install without web login) is `installOperatorName`, the name a server
 * runs an operator's run start as. An operator's name is `token` when an operator token named it
 * and `declared` otherwise; a user, whom Archon resolved itself, has no proof. Undefined for a caller nobody identified.
 */
export function answererOf(
  actor: RunActor
): { by: NonNullable<ItemActor['by']>; byProof: ItemActor['byProof'] } | undefined {
  switch (actor.kind) {
    case 'operator':
      return 'proof' in actor
        ? { by: { declared: actor.declared }, byProof: actor.proof }
        : {
            by: { declared: actor.declared ?? installOperatorName(process.env) },
            byProof: 'declared',
          };
    case 'user':
      return { by: { userId: actor.userId }, byProof: null };
    case 'unidentified':
    case 'unresolved':
      return undefined;
  }
}

export const RUN_ACTIONS = [
  'answer',
  'cancel',
  'pause',
  'abandon',
  'resume',
  'restart',
  'signal',
  'end_turn',
  'release_container',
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

/** A signed-in user's role; undefined when they have none. */
export type RoleOf = (userId: string) => Promise<UserRole | undefined>;

/**
 * A signed-in user's own row, as far as an operation reads it: the role it acts in and the name
 * and email it is known by. Null when the user has no row.
 */
export type UserOf = (
  userId: string
) => Promise<Pick<User, 'role' | 'display_name' | 'email'> | null>;

/** Read a known actor's role without mistaking an unavailable lookup for an absent role. */
export async function resolveRunActorRole(
  actor: RunActor,
  roleOf: RoleOf
): Promise<UserRole | undefined> {
  const known = requireStartActor(actor);
  if (known.kind !== 'user') return undefined;
  try {
    return await roleOf(known.userId);
  } catch (error) {
    throw new UserLookupFailedError(toError(error));
  }
}

/**
 * Whether `actor` may act on what has no starter: the rule with no starter leaves the
 * operator and an admin. Not knowing who asks throws `UserLookupFailedError`: a failure to
 * report, never a refusal.
 */
export async function adminMay(actor: RunActor, userOf: UserOf): Promise<boolean> {
  const known = requireStartActor(actor);
  const role = await resolveRunActorRole(known, async userId => (await userOf(userId))?.role);
  return authorizeRunAction(known, null, role);
}

/**
 * The role a caller acts in, as the permission text of every operation names it: `operator` for
 * the operator's side, a signed-in user's own role, and none for a caller nobody identified or
 * a user without a role. It reports what {@link adminMay} decides on; it decides nothing.
 */
export const actorRoleSchema = z.enum(['operator', ...userRoleSchema.options]);
export type ActorRole = z.infer<typeof actorRoleSchema>;

/** `actor`'s role. Not knowing who asks throws `UserLookupFailedError`, as {@link adminMay} does. */
export async function actorRole(actor: RunActor, userOf: UserOf): Promise<ActorRole | undefined> {
  const known = requireStartActor(actor);
  return known.kind === 'operator'
    ? 'operator'
    : await resolveRunActorRole(known, async userId => (await userOf(userId))?.role);
}

/** How a refused caller gets admin; every `not_permitted` refusal for want of it ends with this. */
export const ADMIN_GRANT =
  'An operator can make a user an admin (on the CLI: `archon user role <user-id> admin`).';

/** How a refusal names each action: "only … can <verb> it". */
const ACTION_VERB: { readonly [A in RunAction]: string } = {
  answer: 'answer',
  cancel: 'cancel',
  pause: 'pause',
  abandon: 'abandon',
  resume: 'resume',
  restart: 'restart',
  signal: 'signal',
  end_turn: 'end a stalled turn on',
  release_container: 'release the container of',
};

export class RunActionForbiddenError extends Error {
  constructor(
    readonly action: RunAction,
    starterUserId: string | null | undefined
  ) {
    const verb = ACTION_VERB[action];
    super(
      (starterUserId === null
        ? `This run has no recorded starter; only an admin can ${verb} it.`
        : `Only the user who started this run or an admin can ${verb} it.`) + ` ${ADMIN_GRANT}`
    );
    this.name = 'RunActionForbiddenError';
  }
}

/**
 * Which conversations `actor` may reach, for an operator operation whose input names one. On
 * an install without distinct users, and for the operator's own side, every conversation;
 * under distinct users, a signed-in user reaches their own (and every chat or forge
 * conversation, `isConversationVisible`), and a caller nobody identified reaches none
 * (undefined). It is the rule the server's conversation routes apply after their strict
 * identity lookup (`requireConversationVisibility`). Not knowing who asks throws
 * `UserLookupFailedError`.
 */
export function conversationVisibilityOf(
  actor: RunActor,
  distinctUsers: boolean
): ConversationVisibility | undefined {
  const known = requireStartActor(actor);
  if (!distinctUsers || known.kind === 'operator') return { kind: 'all' };
  return known.kind === 'user' ? { kind: 'owner', userId: known.userId } : undefined;
}

/**
 * The caller may not: the table returns it for an `admin` entry before anything is read, and
 * a run entry returns it where the engine's own check (`assertMayAct`) refused, as the table
 * form of {@link RunActionForbiddenError}. The refusal set of every such entry carries it.
 */
export const notPermittedRefusalSchema = z.object({
  code: z.literal('not_permitted'),
  message: z.string(),
});
export type NotPermittedRefusal = z.infer<typeof notPermittedRefusalSchema>;

/** What every set that carries {@link notPermittedRefusalSchema} declares for it. */
export const notPermittedRefusals = {
  not_permitted: {
    kind: 'forbidden',
    meaning:
      'The caller may not do this, and nothing was done. The message says who may, or what to ask for instead.',
  },
} as const;

export function notPermittedRefusal(error: RunActionForbiddenError): NotPermittedRefusal {
  return { code: 'not_permitted', message: error.message };
}
