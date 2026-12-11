/**
 * Archon-OWNED OpenAI (ChatGPT/Codex subscription) OAuth flow (#1924).
 *
 * Why not Pi's `openaiCodexOAuthProvider`: pi-ai (verified through 0.79.1,
 * `dist/utils/oauth/openai-codex.js` `readTokenResponse`) keeps only
 * `{ access, refresh, expires }` from the token response and DROPS the
 * `id_token` — but the Codex CLI requires a real `id_token` JWT in
 * `CODEX_HOME/auth.json` and crashes with "invalid ID token format" on an
 * empty one. Owning the token-response mapping lets Archon capture and
 * preserve the full credential; the token request, refresh decision and error
 * class are the shared ones in `subscription-oauth.ts`.
 *
 * This is the Codex CLI's own public OAuth client (PKCE, no client secret),
 * so the minted tokens are exactly what the native Codex runtime accepts.
 * The authorize-URL construction mirrors Pi's byte-for-byte (same client id,
 * scope, redirect URI, `id_token_add_organizations` + simplified-flow params,
 * `originator=pi`) because that exact construction is the one verified
 * working end-to-end on the #1924 live smoke — only the client-side handling
 * of the response differs.
 *
 * DELIBERATELY manual-paste only: there is NO server-side callback listener.
 * Binding a local fixed-port callback server from a long-lived multi-user
 * process is exactly the wedge pattern of #1963 (an abandoned login holds the
 * port install-wide); the user authorizes in a browser and pastes the
 * redirect URL / code back through `onManualCodeInput` instead.
 */
import { createHash, randomBytes } from 'node:crypto';
import { CHATGPT_OAUTH_CLIENT_ID } from '@archon/providers/codex/credential-env';
import type { OAuthCredentials } from './delivery';
import {
  credentialString,
  authorizationCodeFromPaste,
  subscriptionTokenRequest,
  SubscriptionOAuthError,
  type OAuthProviderInterface,
  type SubscriptionOAuthCredentials,
} from './subscription-oauth';

/** The Codex CLI's public OAuth client id (PKCE — no secret involved); Pi refreshes with it too. */
const OPENAI_CLIENT_ID = CHATGPT_OAUTH_CLIENT_ID;
const OPENAI_AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize';
const OPENAI_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const OPENAI_SCOPE = 'openid profile email offline_access';
/**
 * Registered redirect URI of the Codex CLI client. Nothing listens on it in
 * Archon (see header) — the user copies the final redirect URL (or just the
 * code) from the browser and pastes it back.
 */
const OPENAI_REDIRECT_URI = 'http://localhost:1455/auth/callback';
/** JWT claim object carrying the ChatGPT account id (mirrors Pi). */
const OPENAI_JWT_CLAIM_PATH = 'https://api.openai.com/auth';

/**
 * The OpenAI subscription credential blob Archon stores. Superset of Pi's
 * `{ access, refresh, expires, accountId }` shape, plus the `id_token` the
 * Codex CLI requires. Pi receives the grant as an in-memory `Credential`
 * through its delivered credential store, never through its auth.json; the
 * extra field is safe because Pi's `OAuthCredentials` is index-signature open.
 * `expires` is the raw expiry with no write-time skew, as Pi stores it for this vendor.
 */
interface OpenAiOAuthCredentials extends SubscriptionOAuthCredentials {
  /** ChatGPT account id derived from the access-token JWT claim. */
  accountId: string;
  /** The OpenID id_token — required verbatim by the Codex CLI's auth.json. */
  id_token: string;
}

/** Build the authorize URL with fresh PKCE (S256) + state material. */
function createAuthorizeFlow(): { url: string; verifier: string; state: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('hex');
  const url = new URL(OPENAI_AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', OPENAI_CLIENT_ID);
  url.searchParams.set('redirect_uri', OPENAI_REDIRECT_URI);
  url.searchParams.set('scope', OPENAI_SCOPE);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  // Asks OpenAI to embed organization/account info in the id_token (Pi sets
  // this too); the Codex CLI reads those claims.
  url.searchParams.set('id_token_add_organizations', 'true');
  url.searchParams.set('codex_cli_simplified_flow', 'true');
  url.searchParams.set('originator', 'pi');
  return { url: url.toString(), verifier, state };
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    return JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

/** Extract the ChatGPT account id from an access-token JWT, or null. */
function accountIdFromAccessToken(accessToken: string): string | null {
  const payload = decodeJwtPayload(accessToken);
  const auth = payload?.[OPENAI_JWT_CLAIM_PATH] as { chatgpt_account_id?: unknown } | undefined;
  const accountId = auth?.chatgpt_account_id;
  return typeof accountId === 'string' && accountId.length > 0 ? accountId : null;
}

/**
 * Map a token response onto the stored credential blob. Fails loud on a
 * missing `id_token` at exchange time (the whole point of owning this flow);
 * on refresh, a response that omits `id_token`/`refresh_token` PRESERVES the
 * previous values instead of degrading the blob.
 */
function credentialsFromTokenResponse(
  data: Record<string, unknown>,
  operation: 'exchange' | 'refresh',
  previous?: OAuthCredentials
): OpenAiOAuthCredentials {
  const access = typeof data.access_token === 'string' ? data.access_token : '';
  const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : NaN;
  if (!access || !Number.isFinite(expiresIn)) {
    throw new SubscriptionOAuthError(
      `OpenAI token ${operation} response missing access_token/expires_in.`
    );
  }
  const prevRefresh = typeof previous?.refresh === 'string' ? previous.refresh : '';
  const refresh = typeof data.refresh_token === 'string' ? data.refresh_token : prevRefresh;
  if (!refresh) {
    throw new SubscriptionOAuthError(`OpenAI token ${operation} response missing refresh_token.`);
  }
  const prevIdToken = typeof previous?.id_token === 'string' ? previous.id_token : '';
  const idToken = typeof data.id_token === 'string' && data.id_token ? data.id_token : prevIdToken;
  if (!idToken) {
    // Fail loud: an id_token-less credential reproduces the exact #1924
    // breakage ("invalid ID token format" in the Codex CLI) — never store one.
    throw new SubscriptionOAuthError(
      `OpenAI token ${operation} response did not include an id_token (required by the Codex CLI).`
    );
  }
  const prevAccountId = typeof previous?.accountId === 'string' ? previous.accountId : '';
  const accountId = accountIdFromAccessToken(access) ?? prevAccountId;
  if (!accountId) {
    throw new SubscriptionOAuthError(
      'Failed to extract the ChatGPT account id from the OpenAI access token.'
    );
  }
  return {
    // Preserve any extra fields a future token response taught us to keep.
    ...previous,
    access,
    refresh,
    expires: Date.now() + expiresIn * 1000,
    accountId,
    id_token: idToken,
  };
}

async function tokenRequest(
  body: Record<string, string>,
  operation: 'exchange' | 'refresh',
  signal?: AbortSignal,
  previous?: OAuthCredentials
): Promise<OpenAiOAuthCredentials> {
  const data = await subscriptionTokenRequest(
    OPENAI_TOKEN_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: OPENAI_CLIENT_ID, ...body }),
      signal,
    },
    'OpenAI token'
  );
  return credentialsFromTokenResponse(data, operation, previous);
}

export const openaiOAuthProvider: OAuthProviderInterface = {
  storedExpiry: 'actual',
  async login(callbacks) {
    callbacks.signal?.throwIfAborted();
    const flow = createAuthorizeFlow();
    callbacks.onAuth({
      url: flow.url,
      instructions: 'Authorize in your browser, then paste the final redirect URL or the code.',
    });
    const code = authorizationCodeFromPaste(await callbacks.onManualCodeInput(), flow.state);
    return tokenRequest(
      {
        grant_type: 'authorization_code',
        code,
        code_verifier: flow.verifier,
        redirect_uri: OPENAI_REDIRECT_URI,
      },
      'exchange',
      callbacks.signal
    );
  },
  // Not Pi's refresh: it rebuilds the blob from scratch and would drop the id_token.
  refreshToken: (credentials, options) =>
    tokenRequest(
      { grant_type: 'refresh_token', refresh_token: credentialString(credentials, 'refresh') },
      'refresh',
      options?.signal,
      credentials
    ),
};
