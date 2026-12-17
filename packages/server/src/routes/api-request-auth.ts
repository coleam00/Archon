import type { Context } from 'hono';
import type { Conversation, RunActor, StartActor, User } from '@archon/core';
import * as conversationDb from '@archon/core/db/conversations';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { OPERATOR_TOKEN_PREFIX, operatorTokenName } from '@archon/core/db/operator-tokens';
import {
  isConversationVisible,
  type ConversationVisibility,
} from '@archon/core/db/conversation-visibility';
import {
  requireStartActor,
  RunActionForbiddenError,
  UserLookupFailedError,
} from '@archon/core/operations/run-authorization';
import type { WorkflowOperations } from '@archon/core/operations/workflow-operations';
import * as workflowDb from '@archon/core/db/workflows';
import { getAuth, installHasDistinctUsers } from '../auth';
// Imported from the pure config module rather than the barrel: route tests mock
// '../auth', and the header name must stay the real implementation under them.
import { webAuthHeaderName } from '../auth/config';
import { routeWriters } from '../services/route-writers';
import { apiError, getLog } from './api-route-kit';

interface WebUserContext {
  userId: User['id'];
  role: User['role'];
}

/** `failed`: the request may name a user, and the lookup that would say could not finish. */
type WebUserLookup =
  | { kind: 'user'; user: WebUserContext }
  | { kind: 'absent' }
  | { kind: 'failed'; error: Error };

/**
 * Trusted proxy headers require a proxy that strips client-supplied values, or
 * a loopback-only server. Missing identity leaves solo requests unattributed;
 * the API gate maps it to 401 when authentication is required.
 */
async function lookUpWebUser(c: Context): Promise<WebUserLookup> {
  const auth = getAuth();
  let sessionError: Error | undefined;
  if (auth) {
    try {
      const session = await auth.api.getSession({ headers: c.req.raw.headers });
      if (session?.user) {
        const user = await routeWriters.findOrCreateWebUser(
          session.user.id,
          session.user.name ?? session.user.email ?? undefined
        );
        return { kind: 'user', user: { userId: user.id, role: user.role } };
      }
    } catch (err) {
      // Proxy-authenticated installs can keep attributing requests during a
      // session-backend outage. Without a header the API gate fails closed.
      sessionError = err as Error;
      getLog().warn({ err: err as Error, path: c.req.path }, 'web.session_resolve_failed');
    }
  }

  const headerName = webAuthHeaderName();
  const headerVal = c.req.header(headerName)?.trim();
  if (!headerVal) {
    return sessionError ? { kind: 'failed', error: sessionError } : { kind: 'absent' };
  }
  try {
    const user = await routeWriters.findOrCreateWebUser(headerVal, headerVal);
    return { kind: 'user', user: { userId: user.id, role: user.role } };
  } catch (err) {
    // Attribution is best-effort; the strict credential guard reports 503.
    getLog().warn(
      { err: err as Error, headerPresent: true, path: c.req.path },
      'web.user_resolve_failed'
    );
    return { kind: 'failed', error: err as Error };
  }
}

/**
 * Whether the API gate lets a request in. A failed lookup reads as signed out, so a caller
 * that acts for the user takes `resolveRunActor` or `resolveWebUserId` instead.
 */
export async function resolveAuthContext(c: Context): Promise<WebUserContext | undefined> {
  const lookup = await lookUpWebUser(c);
  return lookup.kind === 'user' ? lookup.user : undefined;
}

/**
 * What a request's operator token says: none sent, the operator it names, a token that is
 * unknown or revoked, or a lookup that could not finish.
 */
type OperatorTokenLookup =
  | { kind: 'none' }
  | { kind: 'operator'; declared: string }
  | { kind: 'refused' }
  | { kind: 'failed'; error: Error };

/** One token lookup per request, shared by the API gate and the route it lets through. */
const operatorTokenLookups = new WeakMap<Request, Promise<OperatorTokenLookup>>();

/**
 * The operator token a request carries as `Authorization: Bearer archon_op_…`. Any other
 * `Authorization` value is not ours and reads as none, so a proxy's own credential passes by.
 * Neither the header nor the token is ever logged.
 */
export function operatorTokenOf(c: Context): Promise<OperatorTokenLookup> {
  const request = c.req.raw;
  let lookup = operatorTokenLookups.get(request);
  if (lookup === undefined) {
    lookup = lookUpOperatorToken(c);
    operatorTokenLookups.set(request, lookup);
  }
  return lookup;
}

async function lookUpOperatorToken(c: Context): Promise<OperatorTokenLookup> {
  const [scheme, token] = c.req.header('authorization')?.trim().split(/\s+/) ?? [];
  if (scheme?.toLowerCase() !== 'bearer' || !token?.startsWith(OPERATOR_TOKEN_PREFIX))
    return { kind: 'none' };
  try {
    const declared = await operatorTokenName(token);
    return declared === null ? { kind: 'refused' } : { kind: 'operator', declared };
  } catch (err) {
    getLog().warn({ err: err as Error, path: c.req.path }, 'web.operator_token_lookup_failed');
    return { kind: 'failed', error: err as Error };
  }
}

/**
 * The answer to a request whose operator token cannot act: 401 for an unknown or revoked
 * token, with the RFC 6750 challenge a bearer client reads as "this token is bad"; 503 when
 * the lookup failed. Undefined when the token is valid or none was sent.
 */
export async function operatorTokenRefusal(c: Context): Promise<Response | undefined> {
  const token = await operatorTokenOf(c);
  if (token.kind === 'refused') {
    c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
    return apiError(
      c,
      401,
      `This operator token is unknown or revoked. An admin creates one with operatorTokenCreate (on the CLI: \`archon ${operatorDeclarations.operatorTokenCreate.cli.command.join(' ')} --name <name>\`).`
    );
  }
  if (token.kind === 'failed') return identityUnavailable(c, 'operator token');
  return undefined;
}

/**
 * Who acts. An operator token comes first, on every install: it names the operator, and an
 * unknown or revoked one identifies nobody rather than falling back to a session or to the
 * anonymous operator. Without one, the signed-in user, else the operator on an install
 * without distinct users.
 */
export async function resolveRunActor(c: Context): Promise<RunActor> {
  const token = await operatorTokenOf(c);
  if (token.kind === 'operator')
    return { kind: 'operator', declared: token.declared, proof: 'token' };
  if (token.kind === 'failed') return { kind: 'unresolved', error: token.error };
  if (token.kind === 'refused') return { kind: 'unidentified' };
  const lookup = await lookUpWebUser(c);
  if (lookup.kind === 'user') return { kind: 'user', userId: lookup.user.userId };
  if (lookup.kind === 'failed') return { kind: 'unresolved', error: lookup.error };
  return installHasDistinctUsers() ? { kind: 'unidentified' } : { kind: 'operator' };
}

/** The 503 of a route that needs the caller and could not look them up. */
function identityUnavailable(
  c: Context,
  what: 'web identity' | 'session' | 'operator token'
): Response {
  return apiError(
    c,
    503,
    `Could not verify ${what} — backend unavailable. Check the database with \`archon doctor\`, then try again.`
  );
}

/**
 * Who a route that can start work acts for. A failed lookup is the request's 503, so the
 * route calls this before it writes anything. Under enforcement the caller was already
 * resolved on the strict path.
 */
export async function resolveStartActor(
  c: Context,
  visibility: ConversationVisibility
): Promise<{ actor: StartActor } | { error: Response }> {
  if (visibility.kind === 'owner') return { actor: { kind: 'user', userId: visibility.userId } };
  try {
    return { actor: requireStartActor(await resolveRunActor(c)) };
  } catch (error) {
    if (error instanceof UserLookupFailedError) return { error: apiError(c, 503, error.message) };
    throw error;
  }
}

/** The caller's user id, undefined for an anonymous request. Throws when the lookup failed. */
export async function resolveWebUserId(c: Context): Promise<string | undefined> {
  const lookup = await lookUpWebUser(c);
  if (lookup.kind === 'failed') throw lookup.error;
  return lookup.kind === 'user' ? lookup.user.userId : undefined;
}

/** {@link resolveWebUserId} for a route that answers a failed lookup itself, with a 503. */
export async function identifyOptionalWebUser(
  c: Context
): Promise<{ userId?: string } | { error: Response }> {
  const lookup = await lookUpWebUser(c);
  if (lookup.kind === 'failed') {
    return { error: identityUnavailable(c, 'web identity') };
  }
  return lookup.kind === 'user' ? { userId: lookup.user.userId } : {};
}

/**
 * Credential endpoints must distinguish missing identity (401) from a backend
 * outage (503). Unlike soft attribution, a session outage cannot use a header
 * fallback here.
 */
export async function requireWebUser(
  c: Context,
  failMessage = 'Web authentication required'
): Promise<WebUserContext | { error: Response }> {
  const auth = getAuth();
  if (auth) {
    let session: Awaited<ReturnType<typeof auth.api.getSession>> | undefined;
    try {
      session = await auth.api.getSession({ headers: c.req.raw.headers });
    } catch (err) {
      getLog().error({ err: err as Error }, 'web.session_resolve_failed');
      return { error: identityUnavailable(c, 'session') };
    }
    if (session?.user) {
      try {
        const user = await routeWriters.findOrCreateWebUser(
          session.user.id,
          session.user.name ?? session.user.email ?? undefined
        );
        return { userId: user.id, role: user.role };
      } catch (err) {
        getLog().error({ err: err as Error }, 'web.user_resolve_failed');
        return { error: identityUnavailable(c, 'web identity') };
      }
    }
  }

  const headerName = webAuthHeaderName();
  const headerVal = c.req.header(headerName)?.trim();
  if (!headerVal) return { error: apiError(c, 401, failMessage) };
  try {
    const user = await routeWriters.findOrCreateWebUser(headerVal, headerVal);
    return { userId: user.id, role: user.role };
  } catch (err) {
    getLog().error({ err: err as Error, headerPresent: true }, 'web.user_resolve_failed');
    return { error: identityUnavailable(c, 'web identity') };
  }
}

/**
 * Which conversations this request may reach. Under ownership enforcement the
 * caller resolves on the strict path, so neither a missing identity (401) nor an
 * identity-backend outage (503) can fall back to the whole install.
 */
export async function requireConversationVisibility(
  c: Context
): Promise<ConversationVisibility | { error: Response }> {
  if (!installHasDistinctUsers()) return { kind: 'all' };
  const web = await requireWebUser(c, 'Authentication required');
  if ('error' in web) return web;
  return { kind: 'owner', userId: web.userId };
}

/**
 * Bare platform IDs must resolve uniquely across platforms. Dispatch always uses
 * the web adapter's row. SSE prefers web chats but also carries run transcripts
 * from other platforms, so an unambiguous non-web row can be the fallback.
 */
type ConversationKey =
  | { platformId: string }
  | { webPlatformId: string }
  | { webFirstPlatformId: string }
  | { id: string };

async function loadConversation(key: ConversationKey): Promise<Conversation | null> {
  if ('platformId' in key) return conversationDb.findConversationByPlatformId(key.platformId);
  if ('webPlatformId' in key) {
    return conversationDb.getConversationByPlatformId('web', key.webPlatformId);
  }
  if ('webFirstPlatformId' in key) {
    return (
      (await conversationDb.getConversationByPlatformId('web', key.webFirstPlatformId)) ??
      (await conversationDb.findConversationByPlatformId(key.webFirstPlatformId))
    );
  }
  return conversationDb.getConversationById(key.id);
}

/**
 * The authorization every route naming a conversation goes through. Identity is
 * resolved before the row is loaded, so a refused caller learns nothing about
 * which ids exist, and a non-owner gets the same 404 as a missing row because
 * web conversation ids are guessable. A run's own transcript stays readable to
 * any signed-in user, as the run itself is; writing to it stays the owner's.
 *
 * Throws when the conversation lookup fails; callers map that to their 500.
 */
export async function authorizeConversation(
  c: Context,
  key: ConversationKey,
  access: 'read' | 'write',
  resolved?: ConversationVisibility
): Promise<{ conversation: Conversation } | { error: Response }> {
  const visibility = resolved ?? (await requireConversationVisibility(c));
  if ('error' in visibility) return visibility;
  const conversation = await loadConversation(key);
  if (!conversation) return { error: apiError(c, 404, 'Conversation not found') };
  if (isConversationVisible(conversation, visibility)) return { conversation };
  if (access === 'read' && (await workflowDb.isRunTranscriptConversation(conversation.id))) {
    return { conversation };
  }
  getLog().warn(
    {
      conversationId: conversation.id,
      platformType: conversation.platform_type,
      access,
      ownerPresent: conversation.user_id !== null,
    },
    'api.conversation_access_denied'
  );
  return { error: apiError(c, 404, 'Conversation not found') };
}

/**
 * The web row a dispatch or stop names. Solo installs may name an absent row, but never
 * through a failed row lookup.
 */
export async function authorizeWebConversation(
  c: Context,
  platformId: string,
  resolved?: ConversationVisibility
): Promise<{ conversation: Conversation | null } | { error: Response }> {
  const visibility = resolved ?? (await requireConversationVisibility(c));
  if ('error' in visibility) return visibility;
  const key = { webPlatformId: platformId };
  try {
    if (visibility.kind === 'all') return { conversation: await loadConversation(key) };
    return await authorizeConversation(c, key, 'write', visibility);
  } catch (err: unknown) {
    getLog().error({ err, conversationId: platformId }, 'conversation_lookup_failed');
    return { error: apiError(c, 500, 'Failed to load conversation') };
  }
}

/**
 * The web row a dispatch names and who it acts for. The caller is resolved first: a failed
 * user lookup is the 503 even when the conversation cannot be read either.
 */
export async function authorizeDispatchConversation(
  c: Context,
  platformId: string
): Promise<{ conversation: Conversation | null; actor: StartActor } | { error: Response }> {
  const visibility = await requireConversationVisibility(c);
  if ('error' in visibility) return visibility;
  const starter = await resolveStartActor(c, visibility);
  if ('error' in starter) return starter;
  const access = await authorizeWebConversation(c, platformId, visibility);
  return 'error' in access ? access : { ...access, ...starter };
}

type AssertRunActionAllowed = WorkflowOperations['assertRunActionAllowed'];
type AuthorizedRun = {
  run: NonNullable<Awaited<ReturnType<typeof workflowDb.getWorkflowRun>>>;
  actor: RunActor;
};

/**
 * The run `runId` and the caller, once the caller may take `action` on it: the one place an
 * HTTP run action decides who may act. Answers the refusal itself, a 404 for a run that does
 * not exist and a 403 for a caller who is not its starter or an admin.
 */
export async function authorizeRunAction(
  c: Context,
  runId: string,
  action: Parameters<AssertRunActionAllowed>[2],
  assertRunActionAllowed: AssertRunActionAllowed
): Promise<AuthorizedRun | Response> {
  const run = await workflowDb.getWorkflowRun(runId);
  if (!run) return apiError(c, 404, 'Workflow run not found');
  const actor = await resolveRunActor(c);
  try {
    await assertRunActionAllowed(run, actor, action);
  } catch (error) {
    if (error instanceof RunActionForbiddenError) return apiError(c, 403, error.message);
    throw error;
  }
  return { run, actor };
}
