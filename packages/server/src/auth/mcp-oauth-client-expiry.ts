/**
 * Expiry of clients registered by DCR (`/oauth2/register`). Better Auth's provider expires only a
 * client's *secret*, so a client that registered and went away would stay forever, with its
 * grants. Here a DCR client that has gone unused for `DCR_CLIENT_IDLE_MS` is removed together
 * with its grants, and must register again.
 *
 * The expiry is idle-based (issue 7939, folded into 7943): a client in use is never cut off, so
 * there is no fixed instant to put in the registration response. "Unused" is derived from rows
 * the provider already keeps: registered before the cutoff, and holding no live access or
 * refresh token. Every refresh rotates and resets the refresh token's lifetime, so a client that
 * keeps refreshing always holds one.
 *
 * A client without a `clientDiscoveryId` is a DCR registration only because `mcpOAuthPlugins`
 * denies every other way to create one (`clientPrivileges: () => false`); CIMD clients carry
 * `clientDiscoveryId: 'cimd'` and are refreshed from their document instead.
 */
import type { BetterAuthPlugin, DBAdapter } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { createLogger } from '@archon/paths';

const log = createLogger('web-auth');

/** The store calls the sweep makes, so any instance's adapter serves. */
type ClientStore = Pick<DBAdapter, 'findMany' | 'count' | 'deleteMany' | 'delete'>;

/**
 * How long a DCR client may go unused. It equals the provider's default refresh-token lifetime
 * (`refreshTokenExpiresIn`, 30 days), so a client loses its registration only once it could no
 * longer have refreshed anyway.
 */
export const DCR_CLIENT_IDLE_MS = 30 * 24 * 60 * 60 * 1000;

/** The provider's grant rows that name a client. Postgres cascades them; the rule must not rely on that. */
const CLIENT_GRANT_MODELS = [
  'oauthAccessToken',
  'oauthRefreshToken',
  'oauthConsent',
  'oauthClientResource',
] as const;

async function holdsLiveToken(adapter: ClientStore, clientId: string, now: Date): Promise<boolean> {
  for (const model of ['oauthRefreshToken', 'oauthAccessToken'] as const) {
    const live = await adapter.count({
      model,
      where: [
        { field: 'clientId', value: clientId },
        { field: 'revoked', value: null },
        { field: 'expiresAt', operator: 'gt', value: now },
      ],
    });
    if (live > 0) return true;
  }
  return false;
}

/** Remove every DCR client unused for `DCR_CLIENT_IDLE_MS` as of `now`, with its grants; answers their ids. */
export async function removeExpiredDcrClients(adapter: ClientStore, now: Date): Promise<string[]> {
  const candidates = await adapter.findMany<{ clientId: string }>({
    model: 'oauthClient',
    where: [
      { field: 'clientDiscoveryId', value: null },
      { field: 'createdAt', operator: 'lt', value: new Date(now.getTime() - DCR_CLIENT_IDLE_MS) },
    ],
  });
  const removed: string[] = [];
  for (const { clientId } of candidates) {
    if (await holdsLiveToken(adapter, clientId, now)) continue;
    for (const model of CLIENT_GRANT_MODELS) {
      await adapter.deleteMany({ model, where: [{ field: 'clientId', value: clientId }] });
    }
    await adapter.delete({ model: 'oauthClient', where: [{ field: 'clientId', value: clientId }] });
    // A client id is public; its secret is never read here.
    log.info({ clientId }, 'mcp_oauth.dcr_client_expired');
    removed.push(clientId);
  }
  return removed;
}

/**
 * Sweeps expired DCR clients before every OAuth-provider request, so an expired client is
 * refused on its first request after expiry rather than at some later sweep. `/oauth2/*`
 * traffic is a few requests per sign-in or refresh, so the sweep is not throttled. `/mcp` needs
 * no check: a client whose access token is live is not expired by definition.
 */
export function mcpOAuthClientExpiry() {
  return {
    id: 'archon-mcp-client-expiry',
    hooks: {
      before: [
        {
          matcher: ctx => ctx.path?.startsWith('/oauth2/') === true,
          handler: createAuthMiddleware(async ctx => {
            await removeExpiredDcrClients(ctx.context.adapter, new Date());
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}
