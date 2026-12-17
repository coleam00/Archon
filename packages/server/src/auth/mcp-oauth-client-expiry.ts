/**
 * Removal of clients registered by DCR (`/oauth2/register`). Registration is open to anyone who
 * reaches a public install, and Better Auth's provider expires only a client's *secret*, so
 * without this module a client that registered and went away would stay forever, with its grants.
 * Two rules remove a DCR client, together with its grants:
 *
 * - Idle expiry: a client unused for `DCR_CLIENT_IDLE_MS` must register again. The expiry is
 *   idle-based (issue 7939, folded into 7943): a client in use is never cut off, so there is no
 *   fixed instant to put in the registration response. "Unused" is derived from rows the provider
 *   already keeps: registered before the cutoff, and holding no live access or refresh token.
 *   Every refresh rotates and resets the refresh token's lifetime, so a client that keeps
 *   refreshing always holds one.
 * - The cap: a DCR client nobody ever used is removed once `DCR_UNUSED_CLIENT_CAP` newer DCR
 *   clients exist, so at most that many never-used ones are kept and the oldest go first. The registration rate limit (./instance) bounds one address; the cap
 *   bounds a caller rotating addresses.
 *
 * A client without a `clientDiscoveryId` is a DCR registration only because `mcpOAuthPlugins`
 * denies every other way to create one (`clientPrivileges: () => false`); CIMD clients carry
 * `clientDiscoveryId: 'cimd'` and are refreshed from their document instead.
 */
import type { BetterAuthPlugin, DBAdapter, Where } from 'better-auth';
import { createAuthMiddleware, isAPIError } from 'better-auth/api';
import { createLogger } from '@archon/paths';

const log = createLogger('web-auth');

/** The store calls the rules make, so any instance's adapter serves. */
type ClientStore = Pick<DBAdapter, 'findOne' | 'findMany' | 'count' | 'deleteMany' | 'delete'>;

type DcrClient = { clientId: string; createdAt: Date };

/**
 * How long a DCR client may go unused. It equals the provider's default refresh-token lifetime
 * (`refreshTokenExpiresIn`, 30 days), so a client loses its registration only once it could no
 * longer have refreshed anyway.
 */
export const DCR_CLIENT_IDLE_MS = 30 * 24 * 60 * 60 * 1000;

/** How many never-used DCR clients are kept. Far above what one install's own clients register. */
export const DCR_UNUSED_CLIENT_CAP = 1000;

/** Rows read per query when a rule walks the clients. */
const PAGE = 100;

/** The provider's grant rows that name a client. Postgres cascades them; the rules must not rely on that. */
const CLIENT_GRANT_MODELS = [
  'oauthAccessToken',
  'oauthRefreshToken',
  'oauthConsent',
  'oauthClientResource',
] as const;

/**
 * The rows only a person's sign-in creates. Registration itself creates the client's resource
 * link, so that is not one. Consent counts because the provider deletes token rows on revocation.
 */
const USE_MODELS = ['oauthConsent', 'oauthRefreshToken', 'oauthAccessToken'] as const;

const DCR_ONLY: Where = { field: 'clientDiscoveryId', value: null };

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

async function wasEverUsed(adapter: ClientStore, clientId: string): Promise<boolean> {
  for (const model of USE_MODELS) {
    if ((await adapter.count({ model, where: [{ field: 'clientId', value: clientId }] })) > 0) {
      return true;
    }
  }
  return false;
}

/** Whether a DCR client is unused for `DCR_CLIENT_IDLE_MS` as of `now`. */
async function isExpired(adapter: ClientStore, client: DcrClient, now: Date): Promise<boolean> {
  return (
    client.createdAt.getTime() < now.getTime() - DCR_CLIENT_IDLE_MS &&
    !(await holdsLiveToken(adapter, client.clientId, now))
  );
}

async function removeDcrClient(
  adapter: ClientStore,
  clientId: string,
  reason: 'expired' | 'over_cap'
): Promise<void> {
  for (const model of CLIENT_GRANT_MODELS) {
    await adapter.deleteMany({ model, where: [{ field: 'clientId', value: clientId }] });
  }
  await adapter.delete({ model: 'oauthClient', where: [{ field: 'clientId', value: clientId }] });
  // A client id is public; its secret is never read here.
  log.info({ clientId, reason }, 'mcp_oauth.dcr_client_removed');
}

/**
 * DCR clients oldest first, matching `where`, page by page. `kept()` is how many rows a caller
 * left in place so far, so the next page starts after them however many it removed.
 */
async function* dcrClients(
  adapter: ClientStore,
  where: Where[],
  kept: () => number
): AsyncGenerator<DcrClient> {
  for (;;) {
    const page = await adapter.findMany<DcrClient>({
      model: 'oauthClient',
      where: [DCR_ONLY, ...where],
      sortBy: { field: 'createdAt', direction: 'asc' },
      limit: PAGE,
      offset: kept(),
    });
    yield* page;
    if (page.length < PAGE) return;
  }
}

/** Remove every DCR client unused for `DCR_CLIENT_IDLE_MS` as of `now`, with its grants; answers their ids. */
export async function removeExpiredDcrClients(adapter: ClientStore, now: Date): Promise<string[]> {
  const cutoff = new Date(now.getTime() - DCR_CLIENT_IDLE_MS);
  const removed: string[] = [];
  let kept = 0;
  for await (const client of dcrClients(
    adapter,
    [{ field: 'createdAt', operator: 'lt', value: cutoff }],
    () => kept
  )) {
    if (await isExpired(adapter, client, now)) {
      await removeDcrClient(adapter, client.clientId, 'expired');
      removed.push(client.clientId);
    } else kept++;
  }
  return removed;
}

/** Remove the DCR client `clientId` if it is expired as of `now`; answers whether it did. */
export async function removeDcrClientIfExpired(
  adapter: ClientStore,
  clientId: string,
  now: Date
): Promise<boolean> {
  const client = await adapter.findOne<DcrClient>({
    model: 'oauthClient',
    where: [DCR_ONLY, { field: 'clientId', value: clientId }],
  });
  if (!client || !(await isExpired(adapter, client, now))) return false;
  await removeDcrClient(adapter, clientId, 'expired');
  return true;
}

/**
 * Remove every never-used DCR client that has at least `cap` newer DCR clients, with its grants;
 * answers their ids. Only the newest `cap` can therefore be never-used, and a client that just
 * registered is never among those removed. A used client is never removed here.
 */
export async function removeUnusedDcrClientsOverCap(
  adapter: ClientStore,
  cap: number = DCR_UNUSED_CLIENT_CAP
): Promise<string[]> {
  // The oldest `older` clients are the ones with at least `cap` newer clients.
  let older = (await adapter.count({ model: 'oauthClient', where: [DCR_ONLY] })) - cap;
  const removed: string[] = [];
  let kept = 0;
  if (older <= 0) return removed;
  for await (const { clientId } of dcrClients(adapter, [], () => kept)) {
    if (older-- <= 0) break;
    if (await wasEverUsed(adapter, clientId)) {
      kept++;
      continue;
    }
    await removeDcrClient(adapter, clientId, 'over_cap');
    removed.push(clientId);
  }
  return removed;
}

/**
 * Runs the rules where they matter, never on every request:
 * - Before `/oauth2/authorize`, the client named is removed if it has expired, so the provider
 *   refuses it with `invalid_client` on its first sign-in after expiry. Authorize is the only way
 *   back in: an expired client holds no live refresh token, and a code needs a fresh authorize.
 *   `/mcp` needs no check: a client whose access token is live is not expired by definition.
 * - After a successful `/oauth2/register`, the cap and then the idle sweep run. Registration is
 *   the only source of new client rows, so cleanup runs where growth happens, as often as the
 *   registration rate limit allows.
 */
export function mcpOAuthClientExpiry() {
  return {
    id: 'archon-mcp-client-expiry',
    hooks: {
      before: [
        {
          matcher: ctx => ctx.path === '/oauth2/authorize',
          handler: createAuthMiddleware(async ctx => {
            const clientId: unknown = ctx.query?.client_id;
            if (typeof clientId === 'string') {
              await removeDcrClientIfExpired(ctx.context.adapter, clientId, new Date());
            }
          }),
        },
      ],
      after: [
        {
          matcher: ctx => ctx.path === '/oauth2/register',
          handler: createAuthMiddleware(async ctx => {
            if (isAPIError(ctx.context.returned)) return;
            await removeUnusedDcrClientsOverCap(ctx.context.adapter);
            await removeExpiredDcrClients(ctx.context.adapter, new Date());
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}
