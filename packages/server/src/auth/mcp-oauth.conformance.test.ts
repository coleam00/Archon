/**
 * MCP OAuth discovery as a hosted client sees it, served by a real Better Auth instance with
 * the `mcp()` plugin: the `/mcp` 401 challenge, then the protected-resource and
 * authorization-server documents it points to. Better Auth runs on its memory adapter: the
 * database URL only turns web login on and is never connected.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { registerApiGate } from '../routes/api-gate';
import { mountWebAuth } from '../server-routes';
import { getAuth, resetAuthForTest } from './instance';

const PUBLIC = 'https://archon.example.com';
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
  resetAuthForTest(memoryAdapter({ remote_agent_auth_oauth_resource: [] }));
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
  test('/mcp without credentials is challenged with the protected-resource metadata and baseline scope', async () => {
    const res = await serve({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: PUBLIC }).request('/mcp', {
      method: 'POST',
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe(
      `Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp", scope="operator:read"`
    );
  });

  test('protected-resource metadata names /mcp and the public URL as its authorization server', async () => {
    const res = await serve({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: PUBLIC }).request(
      '/.well-known/oauth-protected-resource/mcp'
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.resource).toBe(`${PUBLIC}/mcp`);
    expect(body.authorization_servers).toEqual([PUBLIC]);
    expect(body.scopes_supported).toEqual(['operator:read', 'operator:write']);
  });

  test('authorization-server metadata: issuer is the public URL, PKCE S256, iss, and only the honoured auth methods', async () => {
    const res = await serve({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: PUBLIC }).request(
      '/.well-known/oauth-authorization-server'
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.issuer).toBe(PUBLIC);
    expect(body.code_challenge_methods_supported).toEqual(['S256']);
    expect(body.authorization_response_iss_parameter_supported).toBe(true);
    expect(body.token_endpoint_auth_methods_supported).toEqual(['none', 'private_key_jwt']);
    // Only grants the issuer can complete: a refresh token needs offline_access, not offered yet.
    expect(body.grant_types_supported).toEqual(['authorization_code']);
    expect(body.scopes_supported).toEqual(['operator:read', 'operator:write']);
    // Client registration is closed until issue 7943.
    expect(body.registration_endpoint).toBeUndefined();
    expect(body.client_id_metadata_document_supported).toBeFalsy();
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
    test(`${name}: no metadata, and /mcp keeps the bare operator-token challenge`, async () => {
      const app = serve(env);
      for (const path of [
        '/.well-known/oauth-protected-resource/mcp',
        '/.well-known/oauth-authorization-server',
      ]) {
        expect((await app.request(path)).status).toBe(404);
      }
      const res = await app.request('/mcp', { method: 'POST' });
      expect(res.status).toBe(401);
      expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
      const { error } = (await res.json()) as { error: string };
      expect(error).toContain('archon_op_');
      expect(error).toMatch(hint);
    });
  }
});
