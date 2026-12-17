import { describe, expect, test } from 'bun:test';
import { resolveMcpOAuth } from './mcp-oauth';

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
