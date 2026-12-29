/**
 * Who may use a writing route the operator table does not hold. The route says it on its own
 * definition, so it is in `/api/openapi.json`, and `route-access.integration.test.ts` refuses a
 * writing route that says nothing. For `admin` the statement is the check
 * ({@link createAdminRoute}); the other rules are the handler's own.
 */
import { createRoute } from '@hono/zod-openapi';
import type { Context, MiddlewareHandler } from 'hono';
import type { StartActor } from '@archon/core';
import { getUserById } from '@archon/core/db/users';
import type { OperationPermission } from '@archon/core/operations/operation';
import {
  adminMay,
  requireStartActor,
  UserLookupFailedError,
} from '@archon/core/operations/run-authorization';
import { resolveRunActor } from './api-request-auth';
import { apiError, getLog, jsonError, WEB_AUTH_REQUIRED } from './api-route-kit';

/** The key of a route definition that holds its {@link RouteAccess}. */
export const WHO_MAY_USE = 'x-archon-who-may-use';

/**
 * The operator table's words, which `OperationPermission` describes, and `self`: a signed-in
 * user, for what is their own.
 */
export type RouteAccess =
  | Extract<OperationPermission, 'admin' | 'identified' | 'conversationAccess' | 'anyone'>
  | 'self';

/** States who may use a route, to spread into `createRoute`. An admin route is {@link createAdminRoute}. */
export function whoMayUse(access: Exclude<RouteAccess, 'admin'>): {
  [WHO_MAY_USE]: RouteAccess;
} {
  return { [WHO_MAY_USE]: access };
}

type AdminCaller = Exclude<StartActor, { kind: 'unidentified' }>;
const adminCallers = new WeakMap<Request, AdminCaller>();

/** The operator or admin whom an admin route let in. */
export function adminCaller(c: Context): AdminCaller {
  const caller = adminCallers.get(c.req.raw);
  if (caller === undefined) throw new Error(`${c.req.path} is not an admin route`);
  return caller;
}

const adminOnly = (action: string): string => `Only the operator or an admin may ${action}`;

/** Lets in the operator or an admin, before the request's input is validated. */
function requireAdmin(action: string): MiddlewareHandler {
  return async (c, next) => {
    try {
      const actor = requireStartActor(await resolveRunActor(c));
      if (actor.kind === 'unidentified') {
        return apiError(c, 401, `Web authentication required to ${action}`);
      }
      if (!(await adminMay(actor, getUserById))) return apiError(c, 403, adminOnly(action));
      adminCallers.set(c.req.raw, actor);
    } catch (error) {
      if (!(error instanceof UserLookupFailedError)) throw error;
      getLog().error({ err: error.cause, action }, 'auth.admin_check_failed');
      return apiError(c, 503, error.message);
    }
    return next();
  };
}

/**
 * `createRoute` for what belongs to the whole install or a whole project. `action` completes
 * "Only the operator or an admin may ...".
 */
export function createAdminRoute(
  action: string,
  route: Parameters<typeof createRoute>[0]
): ReturnType<typeof createRoute> {
  return createRoute({
    ...route,
    [WHO_MAY_USE]: 'admin' satisfies RouteAccess,
    middleware: requireAdmin(action),
    responses: {
      ...route.responses,
      401: WEB_AUTH_REQUIRED,
      403: jsonError(adminOnly(action)),
      503: jsonError('The caller could not be looked up'),
    },
  });
}
