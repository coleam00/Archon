import { describe, expect, test } from 'bun:test';
import {
  mcpScopeFor,
  mcpScopesCover,
  mcpTokenHash,
  oauthClientEndpoint,
  resolveMcpOAuth,
} from './mcp-oauth';

const WEB_LOGIN = {
  DATABASE_URL: 'postgresql://nobody@127.0.0.1/never',
  BETTER_AUTH_SECRET: 'a-secure-better-auth-secret-with-32-characters',
};

describe('resolveMcpOAuth', () => {
  test('is off without web login, even with a public URL', () => {
    expect(resolveMcpOAuth({ ARCHON_PUBLIC_URL: 'https://archon.example.com' })).toEqual({
      kind: 'off',
      reason: 'no_web_login',
    });
  });

  test('is off with web login but no public URL', () => {
    expect(resolveMcpOAuth(WEB_LOGIN)).toEqual({ kind: 'off', reason: 'no_public_url' });
  });

  test('is off when the public URL carries a path', () => {
    expect(
      resolveMcpOAuth({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: 'https://example.com/archon' })
    ).toEqual({ kind: 'off', reason: 'public_url_has_path' });
  });

  test('issuer is <public>/api/auth and the resource is <public>/mcp', () => {
    expect(
      resolveMcpOAuth({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: 'https://archon.example.com/' })
    ).toEqual({
      kind: 'on',
      issuer: 'https://archon.example.com/api/auth',
      resource: 'https://archon.example.com/mcp',
    });
  });

  test('http is accepted on loopback and refused off it', () => {
    expect(
      resolveMcpOAuth({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: 'http://127.0.0.1:3090' })
    ).toMatchObject({ kind: 'on', issuer: 'http://127.0.0.1:3090/api/auth' });
    expect(() =>
      resolveMcpOAuth({ ...WEB_LOGIN, ARCHON_PUBLIC_URL: 'http://192.168.1.10:3090' })
    ).toThrow(/ARCHON_PUBLIC_URL must be an https URL/);
  });
});

test.each([
  ['/api/auth/oauth2/register', 'register'],
  ['/api/auth/oauth2/authorize', 'authorize'],
  ['/api/auth/sign-in/email', 'login'],
  ['/api/auth/sign-up/email', 'login'],
  ['/api/auth/oauth2/consent', 'consent'],
  ['/api/auth/oauth2/token', 'token'],
  ['/api/auth/oauth2/revoke', null],
  ['/api/auth/get-session', null],
] as const)('oauthClientEndpoint(%s) is %p', (path, endpoint) => {
  expect(oauthClientEndpoint(path)).toBe(endpoint);
});

describe('operator scopes', () => {
  test('a read needs operator:read and anything else operator:write', () => {
    expect(mcpScopeFor(true)).toBe('operator:read');
    expect(mcpScopeFor(false)).toBe('operator:write');
  });

  test('operator:write covers reads; operator:read does not cover writes', () => {
    expect(mcpScopesCover(['operator:read'], 'operator:read')).toBe(true);
    expect(mcpScopesCover(['operator:write'], 'operator:read')).toBe(true);
    expect(mcpScopesCover(['operator:write'], 'operator:write')).toBe(true);
    expect(mcpScopesCover(['operator:read'], 'operator:write')).toBe(false);
    expect(mcpScopesCover(['offline_access'], 'operator:read')).toBe(false);
  });
});

test("a token's hash is the provider's own 'hashed' form, so tokens stored before Archon hashed them still work", () => {
  // SHA-256 of `abc` (FIPS 180-4), as unpadded base64url.
  expect(mcpTokenHash('abc')).toBe('ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0');
});
