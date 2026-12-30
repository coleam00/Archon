/**
 * Better Auth React client (opt-in web auth).
 *
 * Same-origin posture: we omit `baseURL` so the client targets the current
 * origin's `/api/auth/*`. In production the SPA and API share an origin; in dev
 * the Vite `/api` proxy forwards to the backend, keeping the session cookie
 * first-party. This only matters when the server has web auth enabled
 * (GET /api/auth/status → { enabled: true }); when disabled, `useSession` still
 * fires its request but the result is ignored after the status check.
 *
 * `oauthProviderClient` attaches the signed OAuth query of the page (what the server's
 * authorization endpoint put on /login and /oauth/consent) to every sign-in and consent
 * POST, so the server can continue an MCP client's authorization after it.
 */
import { oauthProviderClient } from '@better-auth/oauth-provider/client';
import { createAuthClient } from 'better-auth/react';
import { withBasePath } from '@/lib/base-path';

// The auth routes follow the base path; the origin stays the page's own.
export const authClient = createAuthClient({
  basePath: withBasePath('/api/auth'),
  plugins: [oauthProviderClient()],
});

export const { useSession, signIn, signUp, signOut } = authClient;
