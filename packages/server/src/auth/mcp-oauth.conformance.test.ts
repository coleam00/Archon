/**
 * MCP OAuth discovery as a hosted client sees it, served by a real Better Auth instance with
 * the `mcp()` plugin: the `/mcp` 401 challenge, then the protected-resource and
 * authorization-server documents it points to. buildAuth's own options run with a memory
 * adapter in place of PostgreSQL, as in instance.login.test.ts: the database URL only turns
 * web login on, and its pg.Pool never connects.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import {
  discoverOAuthServerInfo,
  extractWWWAuthenticateParams,
} from '@modelcontextprotocol/client';

// Taken before the mock below replaces the module.
const realModule = await import('better-auth');
const realBetterAuth = realModule.betterAuth;
const { memoryAdapter } = await import('better-auth/adapters/memory');

mock.module('better-auth', () => ({
  ...realModule,
  betterAuth: (options: Parameters<typeof realBetterAuth>[0]) =>
    realBetterAuth({
      ...options,
      database: memoryAdapter({
        remote_agent_auth_oauth_resource: [],
        // Read by the DCR expiry check before /oauth2/authorize.
        remote_agent_auth_oauth_client: [],
      }),
    }),
}));
const { registerApiGate } = await import('../routes/api-gate');
const { mountWebAuth } = await import('../server-routes');
const { getAuth, resetAuthForTest } = await import('./instance');

const PUBLIC = 'https://archon.example.com';
const ISSUER = `${PUBLIC}/api/auth`;
const AS_METADATA = '/.well-known/oauth-authorization-server/api/auth';
const WEB_LOGIN = {
  DATABASE_URL: 'postgresql://nobody@127.0.0.1:9/never',
  BETTER_AUTH_SECRET: 'a-secure-better-auth-secret-with-32-characters',
};
const ENV_KEYS = ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'ARCHON_PUBLIC_URL'] as const;
const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));

/** The server's gate, Better Auth mounts and a 404 fallback, under `env`. */
function serve(env: Partial<Record<(typeof ENV_KEYS)[number], string>>): OpenAPIHono {
  for (const k of ENV_KEYS) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  resetAuthForTest();
  getAuth();
  const app = new OpenAPIHono();
  mountWebAuth(app);
  registerApiGate(app);
  return app;
}

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetAuthForTest();
});

describe('MCP OAuth discovery on an install with web login and a public URL', () => {
  test('/mcp without credentials is challenged with the protected-resource metadata and the read scope', async () => {
    const res = await serve({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: PUBLIC }).request('/mcp', {
      method: 'POST',
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe(
      `Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp", scope="operator:read"`
    );
    const { error } = (await res.json()) as { error: string };
    expect(error).toContain('archon_op_');
  });

  test('protected-resource metadata names /mcp and the public URL as its authorization server', async () => {
    const res = await serve({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: PUBLIC }).request(
      '/.well-known/oauth-protected-resource/mcp'
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.resource).toBe(`${PUBLIC}/mcp`);
    expect(body.authorization_servers).toEqual([ISSUER]);
    expect(body.scopes_supported).toEqual(['operator:read', 'operator:write']);
    // Exactly the fields the coverage record in mcp-oauth.ts lists: no DPoP.
    expect(Object.keys(body).sort()).toEqual([
      'authorization_servers',
      'bearer_methods_supported',
      'resource',
      'scopes_supported',
    ]);
  });

  test('authorization-server metadata: issuer is <public>/api/auth, PKCE S256, iss, and only the honoured auth methods', async () => {
    const res = await serve({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: PUBLIC }).request(AS_METADATA);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.issuer).toBe(ISSUER);
    expect(body.code_challenge_methods_supported).toEqual(['S256']);
    expect(body.authorization_response_iss_parameter_supported).toBe(true);
    expect(body.token_endpoint_auth_methods_supported).toEqual([
      'none',
      'client_secret_basic',
      'client_secret_post',
      'private_key_jwt',
    ]);
    expect(body.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    expect(body.scopes_supported).toEqual(['operator:read', 'operator:write', 'offline_access']);
    // A client registers by metadata document (preferred) or by DCR.
    expect(body.client_id_metadata_document_supported).toBe(true);
    expect(body.registration_endpoint).toBe(`${ISSUER}/oauth2/register`);
    // Exactly the fields the coverage record in mcp-oauth.ts lists: no DPoP, no back-channel
    // logout, no JWKS (tokens are opaque).
    expect(Object.keys(body).sort()).toEqual([
      'authorization_endpoint',
      'authorization_response_iss_parameter_supported',
      'client_id_metadata_document_supported',
      'code_challenge_methods_supported',
      'grant_types_supported',
      'introspection_endpoint',
      'introspection_endpoint_auth_methods_supported',
      'introspection_endpoint_auth_signing_alg_values_supported',
      'issuer',
      'registration_endpoint',
      'response_modes_supported',
      'response_types_supported',
      'revocation_endpoint',
      'revocation_endpoint_auth_methods_supported',
      'revocation_endpoint_auth_signing_alg_values_supported',
      'scopes_supported',
      'token_endpoint',
      'token_endpoint_auth_methods_supported',
      'token_endpoint_auth_signing_alg_values_supported',
    ]);
  });
});

describe('the official MCP SDK client discovers the authorization server', () => {
  test('from the /mcp 401 through RFC 9728 and RFC 8414 path insertion to the issuer', async () => {
    const app = serve({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: PUBLIC });
    const fetchFn = async (url: string | URL, init?: RequestInit) => app.request(String(url), init);
    const challenge = await fetchFn(`${PUBLIC}/mcp`, { method: 'POST' });
    const { resourceMetadataUrl } = extractWWWAuthenticateParams(challenge);
    const info = await discoverOAuthServerInfo(`${PUBLIC}/mcp`, { resourceMetadataUrl, fetchFn });
    expect(info.authorizationServerUrl).toBe(ISSUER);
    expect(info.resourceMetadata?.resource).toBe(`${PUBLIC}/mcp`);
    expect(info.authorizationServerMetadata).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth2/authorize`,
      token_endpoint: `${ISSUER}/oauth2/token`,
    });
  });
});

describe('MCP OAuth addresses come from the public URL, whatever the request names', () => {
  // A TLS proxy forwards plain http, often to 127.0.0.1, and any client can set Host.
  const requests: [string, Record<string, string>][] = [
    ['http://127.0.0.1:3090', {}],
    ['http://archon.example.com', {}],
    ['http://127.0.0.1:3090', { Host: 'attacker.example' }],
  ];

  test('every endpoint in the authorization-server document is under <public>/api/auth, at both paths the provider answers', async () => {
    const app = serve({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: PUBLIC });
    for (const path of [AS_METADATA, '/api/auth/.well-known/oauth-authorization-server'])
      for (const [origin, headers] of requests) {
        const res = await app.request(`${origin}${path}`, { headers });
        const body = (await res.json()) as Record<string, unknown>;
        expect({ path, origin, issuer: body.issuer }).toEqual({ path, origin, issuer: ISSUER });
        expect(body).not.toHaveProperty('dpop_signing_alg_values_supported');
        expect(body.client_id_metadata_document_supported).toBe(true);
        for (const key of Object.keys(body).filter(k => k.endsWith('_endpoint'))) {
          expect({ origin, key, url: body[key] }).toEqual({
            origin,
            key,
            url: expect.stringMatching(new RegExp(`^${ISSUER}/`)),
          });
        }
      }
  });

  test('the protected-resource document names the public resource and issuer', async () => {
    const app = serve({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: PUBLIC });
    for (const [origin, headers] of requests) {
      const res = await app.request(`${origin}/.well-known/oauth-protected-resource/mcp`, {
        headers,
      });
      const body = (await res.json()) as Record<string, unknown>;
      expect({ origin, resource: body.resource, servers: body.authorization_servers }).toEqual({
        origin,
        resource: `${PUBLIC}/mcp`,
        servers: [ISSUER],
      });
    }
  });

  test('the authorize endpoint answers on the public base too', async () => {
    const app = serve({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: PUBLIC });
    for (const [origin, headers] of requests) {
      const res = await app.request(`${origin}/api/auth/oauth2/authorize?client_id=unknown`, {
        headers,
      });
      // An unknown client is sent to Better Auth's error page, built from the base it sees.
      expect({ origin, location: res.headers.get('Location') }).toEqual({
        origin,
        location: expect.stringMatching(new RegExp(`^${PUBLIC}/api/auth/`)),
      });
    }
  });
});

describe('MCP OAuth discovery is absent where OAuth cannot be honoured', () => {
  const cases = [
    { name: 'no web login', env: { ARCHON_PUBLIC_URL: PUBLIC }, hint: /needs web login/ },
    { name: 'web login without a public URL', env: WEB_LOGIN, hint: /needs ARCHON_PUBLIC_URL;/ },
    {
      name: 'a public URL with a path',
      env: { ...WEB_LOGIN, ARCHON_PUBLIC_URL: `${PUBLIC}/archon` },
      hint: /at the root of its host/,
    },
  ];
  for (const { name, env, hint } of cases) {
    test(`${name}: no metadata, no registration, and /mcp keeps the bare operator-token challenge`, async () => {
      const app = serve(env);
      for (const path of ['/.well-known/oauth-protected-resource/mcp', AS_METADATA]) {
        expect((await app.request(path)).status).toBe(404);
      }
      const res = await app.request('/mcp', { method: 'POST' });
      expect(res.status).toBe(401);
      expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
      const { error } = (await res.json()) as { error: string };
      expect(error).toContain('archon_op_');
      expect(error).toMatch(hint);
      const register = await app.request('/api/auth/oauth2/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://client.example/callback'] }),
      });
      expect(register.status).toBe(404);
      expect(((await register.json()) as { error: string }).error).toMatch(hint);
    });
  }
});
