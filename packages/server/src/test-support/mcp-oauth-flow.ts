/**
 * A hosted MCP client's OAuth sign-in against an app that serves Better Auth and `/mcp` as the
 * server does: register the client (registration is closed until issue 7943, so it goes in
 * through the adapter, as an operator would), sign a person up, authorize with consent and PKCE,
 * exchange or refresh at the token endpoint, revoke at the RFC 7009 endpoint, and call a tool on
 * `/mcp` with the access token. One flow for every OAuth test, whatever database the instance
 * runs on.
 */
import { expect } from 'bun:test';
import type { OpenAPIHono } from '@hono/zod-openapi';
import { extractWWWAuthenticateParams } from '@modelcontextprotocol/client';
import type { AuthInstance } from '../auth/instance';
import { mcpAnswer, mcpRequest } from './operation-surface';

export const PUBLIC = 'https://archon.example.com';
export const ISSUER = `${PUBLIC}/api/auth`;
export const RESOURCE = `${PUBLIC}/mcp`;
export const CLIENT_ID = 'hosted-client';
export const REDIRECT_URI = 'https://client.example/callback';

export type TokenAnswer = { status: number; body: Record<string, unknown> };

function base64Url(bytes: ArrayBuffer | Uint8Array): string {
  return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString(
    'base64url'
  );
}

/** A PKCE pair: the verifier and its S256 challenge. */
export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: base64Url(digest) };
}

/** The OAuth flow of the public client `clientId` against `app`. */
export function mcpOAuthFlow(app: OpenAPIHono, { clientId = CLIENT_ID } = {}) {
  const fetch_ = (url: string, init?: RequestInit): Promise<Response> =>
    Promise.resolve(app.request(url, init));

  /** Register the client, linked to `/mcp`, as an operator would. */
  async function registerClient(auth: AuthInstance, name: string): Promise<void> {
    const context = await auth.$context;
    const now = new Date();
    await context.adapter.create({
      model: 'oauthClient',
      data: {
        clientId,
        name,
        redirectUris: [REDIRECT_URI],
        tokenEndpointAuthMethod: 'none',
        grantTypes: ['authorization_code', 'refresh_token'],
        responseTypes: ['code'],
        requirePKCE: true,
        disabled: false,
        createdAt: now,
        updatedAt: now,
      },
    });
    // The provider seeds the resource row on first use; the link needs it present.
    await fetch_(`${PUBLIC}/.well-known/oauth-protected-resource/mcp`);
    await context.adapter.create({
      model: 'oauthClientResource',
      data: { clientId, resourceId: RESOURCE, createdAt: now },
    });
  }

  /** A person signed up and in, by their name (their email unless given); answers their session cookie. */
  async function signIn(email: string, name = email): Promise<string> {
    const res = await fetch_(`${ISSUER}/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'long-enough-password', name }),
    });
    expect(res.status).toBe(200);
    const cookie = res.headers.get('set-cookie')?.split(';')[0];
    if (!cookie) throw new Error('no session cookie');
    return cookie;
  }

  /**
   * The scope a client that follows the MCP spec asks for: the one /mcp's 401 challenge names,
   * read with the official SDK client, plus `offline_access` for a refresh token, as it adds it.
   */
  async function challengedScope(): Promise<string> {
    const challenge = await fetch_(RESOURCE, { method: 'POST' });
    const { scope } = extractWWWAuthenticateParams(challenge);
    if (!scope) throw new Error('the /mcp challenge named no scope');
    return `${scope} offline_access`;
  }

  /**
   * Authorize as `cookie`'s person, consenting when asked, and answer the code and its verifier.
   * A person who already consented to these scopes goes straight back to the client.
   */
  async function authorize(
    cookie: string,
    { scope, resource = RESOURCE }: { scope?: string; resource?: string } = {}
  ): Promise<{ code: string; verifier: string; redirect: URL }> {
    const { verifier, challenge } = await pkce();
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: scope ?? (await challengedScope()),
      state: 'state-1',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource,
    });
    const res = await fetch_(`${ISSUER}/oauth2/authorize?${query}`, {
      headers: { Cookie: cookie },
    });
    const consent = new URL(res.headers.get('location') ?? '', PUBLIC);
    if (consent.pathname !== '/oauth/consent')
      return { code: consent.searchParams.get('code') ?? '', verifier, redirect: consent };
    const accepted = await fetch_(`${ISSUER}/oauth2/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: PUBLIC, Cookie: cookie },
      body: JSON.stringify({ accept: true, oauth_query: consent.search.slice(1) }),
    });
    const { url } = (await accepted.json()) as { url: string };
    const redirect = new URL(url);
    return { code: redirect.searchParams.get('code') ?? '', verifier, redirect };
  }

  async function token(form: Record<string, string>): Promise<TokenAnswer> {
    const res = await fetch_(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, resource: RESOURCE, ...form }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  function exchange(code: string, verifier?: string): Promise<TokenAnswer> {
    return token({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      ...(verifier === undefined ? {} : { code_verifier: verifier }),
    });
  }

  /** A signed-in person's access and refresh tokens for `/mcp`. */
  async function tokensFor(
    email: string,
    name = email
  ): Promise<{ access: string; refresh: string }> {
    const { code, verifier } = await authorize(await signIn(email, name));
    const { status, body } = await exchange(code, verifier);
    expect(status).toBe(200);
    return { access: String(body.access_token), refresh: String(body.refresh_token) };
  }

  /** The RFC 7009 revocation of `revoked` by this client; answers the HTTP status. */
  async function revoke(revoked: string): Promise<number> {
    const res = await fetch_(`${ISSUER}/oauth2/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, token: revoked }),
    });
    return res.status;
  }

  /** One tool call on `/mcp` with `access`: the HTTP status and the tool's structured content. */
  async function callTool(
    access: string,
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<{ status: number; content?: Record<string, unknown> }> {
    const res = await mcpRequest(
      app,
      'tools/call',
      { name, arguments: args },
      { authorization: `Bearer ${access}` }
    );
    if (res.status !== 200) return { status: res.status };
    const answer = await mcpAnswer(res);
    return {
      status: 200,
      content: (answer.result as { structuredContent: Record<string, unknown> }).structuredContent,
    };
  }

  return {
    fetch: fetch_,
    registerClient,
    signIn,
    authorize,
    token,
    exchange,
    tokensFor,
    revoke,
    callTool,
  };
}
