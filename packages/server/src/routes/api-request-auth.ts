import type { Context } from 'hono';
import type { Conversation, RunActor, StartActor, User } from '@archon/core';
import * as conversationDb from '@archon/core/db/conversations';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import type { BearerToken } from '@archon/core/db/mcp-event-subscriptions';
import {
  OPERATOR_TOKEN_PREFIX,
  operatorTokenHash,
  operatorTokenName,
} from '@archon/core/db/operator-tokens';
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
import {
  getAuth,
  getMcpOAuth,
  installHasDistinctUsers,
  verifyMcpAccessToken,
  webPersonOf,
} from '../auth';
import {
  MCP_OAUTH_TOKEN_PREFIX,
  mcpScopeFor,
  mcpScopesCover,
  mcpTokenHash,
} from '../auth/mcp-oauth';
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
 * The user a reverse proxy names on this request, when the operator configured its header
 * (`webAuthHeaderName`). That is only sound behind a proxy that strips client-supplied
 * values, or on a loopback-only server.
 */
function proxyIdentity(c: Context): string | undefined {
  const headerName = webAuthHeaderName();
  return headerName === undefined ? undefined : c.req.header(headerName)?.trim() || undefined;
}

/**
 * The signed-in user, else the one the proxy names. Missing identity leaves solo requests
 * unattributed; the API gate maps it to 401 when authentication is required.
 */
async function lookUpWebUser(c: Context): Promise<WebUserLookup> {
  const auth = getAuth();
  let sessionError: Error | undefined;
  if (auth) {
    try {
      const session = await auth.api.getSession({ headers: c.req.raw.headers });
      if (session?.user) {
        const user = await routeWriters.findOrCreateWebUser(session.user.id, session.user);
        return { kind: 'user', user: { userId: user.id, role: user.role } };
      }
    } catch (err) {
      // Proxy-authenticated installs can keep attributing requests during a
      // session-backend outage. Without a header the API gate fails closed.
      sessionError = err as Error;
      getLog().warn({ err: err as Error, path: c.req.path }, 'web.session_resolve_failed');
    }
  }

  const headerVal = proxyIdentity(c);
  if (headerVal === undefined) {
    return sessionError ? { kind: 'failed', error: sessionError } : { kind: 'absent' };
  }
  try {
    const user = await routeWriters.findOrCreateWebUser(headerVal, { name: headerVal });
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
 * What a request's bearer token says: none sent, the operator an operator token names, the
 * person who granted an OAuth access token to a client, a token that is unknown, revoked or does
 * not fit `/mcp`, or a lookup that could not finish. `refused` and `failed` name which kind of
 * token it was, so the answer can say how to get a working one.
 */
type BearerKind = BearerToken['kind'];
export type BearerLookup =
  | { kind: 'none' }
  | { kind: 'operator'; declared: string }
  | {
      kind: 'oauth';
      userId: User['id'];
      clientId: string;
      scopes: readonly string[];
      /** The resource the token is for: `/mcp`'s. */
      resource: string;
      /** When the token ends, in epoch milliseconds. */
      expiresAt: number;
    }
  | { kind: 'refused'; token: BearerKind }
  | { kind: 'failed'; token: BearerKind; error: Error };

/** `/mcp` and everything under it: the one resource an OAuth access token is for. */
export function isMcpPath(path: string): boolean {
  return path === '/mcp' || path.startsWith('/mcp/');
}

/** One bearer lookup per request, shared by the API gate and the route it lets through. */
const bearerLookups = new WeakMap<Request, Promise<BearerLookup>>();

/**
 * Who the bearer token a request carries acts as: the one place that decides it, for `/api` and
 * `/mcp` alike. An operator token is `Authorization: Bearer archon_op_…`; an OAuth access token
 * is `Bearer archon_at_…`, honoured only on `/mcp` while the install offers OAuth sign-in.
 * Anywhere else it reads as none, as does any `Authorization` value that is not ours, so the
 * request falls to its session or header and a proxy's own credential passes by.
 * Neither the header, the token nor its hash is ever logged.
 */
export function bearerOf(c: Context): Promise<BearerLookup> {
  const request = c.req.raw;
  let lookup = bearerLookups.get(request);
  if (lookup === undefined) {
    const token = bearerTokenOf(c);
    lookup = token === undefined ? Promise.resolve({ kind: 'none' }) : lookUpBearer(token);
    bearerLookups.set(request, lookup);
  }
  return lookup;
}

/** The bearer token a request carries, by kind and hash; undefined for a value that is not ours. */
export function bearerTokenOf(c: Context): BearerToken | undefined {
  const [scheme, token] = c.req.header('authorization')?.trim().split(/\s+/) ?? [];
  if (scheme?.toLowerCase() !== 'bearer' || token === undefined) return undefined;
  // The prefix says which store holds the token, so an operator token never reaches the OAuth
  // store and its path is the one it always was.
  const accessPrefix = MCP_OAUTH_TOKEN_PREFIX.opaqueAccessToken;
  if (token.startsWith(accessPrefix))
    return isMcpPath(c.req.path)
      ? { kind: 'oauth', hash: mcpTokenHash(token.slice(accessPrefix.length)) }
      : undefined;
  return token.startsWith(OPERATOR_TOKEN_PREFIX)
    ? { kind: 'operator', hash: operatorTokenHash(token) }
    : undefined;
}

/**
 * What a token says at this moment, looked up again on every call: for whatever goes on
 * delivering after `bearerOf` let the request in, an open event stream or a webhook subscription.
 */
export async function lookUpBearer({ kind, hash }: BearerToken): Promise<BearerLookup> {
  try {
    return kind === 'oauth' ? await lookUpOAuthToken(hash) : await lookUpOperatorToken(hash);
  } catch (err) {
    getLog().warn({ err: err as Error, bearerKind: kind }, 'web.bearer_lookup_failed');
    return { kind: 'failed', token: kind, error: err as Error };
  }
}

/** Whether a token still acts, at this moment. Throws when the lookup could not finish. */
export async function bearerIsLive(token: BearerToken): Promise<boolean> {
  const bearer = await lookUpBearer(token);
  if (bearer.kind === 'failed')
    throw new Error('Could not verify the token of this subscription; trying again.', {
      cause: bearer.error,
    });
  return bearer.kind === 'operator' || bearer.kind === 'oauth';
}

async function lookUpOperatorToken(hash: string): Promise<BearerLookup> {
  const declared = await operatorTokenName(hash);
  return declared === null
    ? { kind: 'refused', token: 'operator' }
    : { kind: 'operator', declared };
}

/**
 * An OAuth access token acts as the person who consented, mapped to the canonical user as a web
 * session is. The provider decides whether it is active; this adds what `/mcp` requires of it:
 * its resource, and an operator scope, so it covers at least the reads. Which tools it may call
 * beyond that is each tool's own check (`mcp/mcp-route.ts`).
 */
async function lookUpOAuthToken(hash: string): Promise<BearerLookup> {
  const oauth = getMcpOAuth();
  // Without OAuth the token is nobody's credential, as before OAuth existed.
  if (oauth.kind === 'off') return { kind: 'none' };
  const claims = await verifyMcpAccessToken(hash);
  const refused = { kind: 'refused', token: 'oauth' } as const;
  if (
    claims === null ||
    typeof claims.sub !== 'string' ||
    typeof claims.client_id !== 'string' ||
    claims.exp === undefined
  )
    return refused;
  const audience = typeof claims.aud === 'string' ? [claims.aud] : (claims.aud ?? []);
  if (!audience.includes(oauth.resource)) return refused;
  const scopes = typeof claims.scope === 'string' ? claims.scope.split(' ') : [];
  if (!mcpScopesCover(scopes, mcpScopeFor(true))) return refused;
  // The person's own name and email fill what their canonical user row lacks.
  const person = await webPersonOf(claims.sub);
  const user = await routeWriters.findOrCreateWebUser(claims.sub, person ?? undefined);
  return {
    kind: 'oauth',
    userId: user.id,
    clientId: claims.client_id,
    scopes,
    resource: oauth.resource,
    expiresAt: claims.exp * 1000,
  };
}

const BEARER_NAME = {
  operator: 'operator token',
  oauth: 'OAuth access token',
} as const satisfies Record<BearerKind, string>;
const BEARER_REFUSED: Record<BearerKind, string> = {
  operator: `This operator token is unknown or revoked. An admin creates one with operatorTokenCreate (on the CLI: \`archon ${operatorDeclarations.operatorTokenCreate.cli.command.join(' ')} --name <name>\`).`,
  oauth:
    'This OAuth access token is expired, revoked, for another resource, or holds no operator scope; sign in again from your MCP client.',
};

/**
 * The answer to a request whose bearer token cannot act: 401 for an unknown, revoked or
 * unfitting token, with the RFC 6750 challenge a bearer client reads as "this token is bad";
 * 503 when the lookup failed. Undefined when the token is valid or none was sent.
 */
export async function bearerRefusal(c: Context): Promise<Response | undefined> {
  const bearer = await bearerOf(c);
  if (bearer.kind === 'refused') {
    c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
    return apiError(c, 401, BEARER_REFUSED[bearer.token]);
  }
  if (bearer.kind === 'failed') return identityUnavailable(c, BEARER_NAME[bearer.token]);
  return undefined;
}

/**
 * Who acts. A bearer token comes first, on every install: an operator token names the
 * operator, an OAuth access token the person who granted it, and an unknown or revoked one
 * identifies nobody rather than falling back to a session or to the anonymous operator.
 * Without one, the signed-in user, else the operator on an install without distinct users.
 */
export async function resolveRunActor(c: Context): Promise<RunActor> {
  const bearer = await bearerOf(c);
  if (bearer.kind === 'operator')
    return { kind: 'operator', declared: bearer.declared, proof: 'token' };
  if (bearer.kind === 'oauth') return { kind: 'user', userId: bearer.userId };
  if (bearer.kind === 'failed') return { kind: 'unresolved', error: bearer.error };
  if (bearer.kind === 'refused') return { kind: 'unidentified' };
  const lookup = await lookUpWebUser(c);
  if (lookup.kind === 'user') return { kind: 'user', userId: lookup.user.userId };
  if (lookup.kind === 'failed') return { kind: 'unresolved', error: lookup.error };
  return installHasDistinctUsers() ? { kind: 'unidentified' } : { kind: 'operator' };
}

/** The 503 of a route that needs the caller and could not look them up. */
function identityUnavailable(
  c: Context,
  what: 'web identity' | 'session' | (typeof BEARER_NAME)[BearerKind]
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
        const user = await routeWriters.findOrCreateWebUser(session.user.id, session.user);
        return { userId: user.id, role: user.role };
      } catch (err) {
        getLog().error({ err: err as Error }, 'web.user_resolve_failed');
        return { error: identityUnavailable(c, 'web identity') };
      }
    }
  }

  const headerVal = proxyIdentity(c);
  if (headerVal === undefined) return { error: apiError(c, 401, failMessage) };
  try {
    const user = await routeWriters.findOrCreateWebUser(headerVal, { name: headerVal });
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
