import { describe, expect, test } from 'bun:test';
import { resolveBindHost } from './bind-host';

const WEB_LOGIN = {
  DATABASE_URL: 'postgres://localhost/archon',
  BETTER_AUTH_SECRET: 'x'.repeat(32),
};

describe('resolveBindHost', () => {
  test('an install with no login and no HOST listens on loopback only', () => {
    expect(resolveBindHost({})).toEqual({
      hostname: '127.0.0.1',
      reason: 'default',
      loopbackOnly: true,
    });
  });

  test('an empty HOST counts as unset', () => {
    expect(resolveBindHost({ HOST: '' }).hostname).toBe('127.0.0.1');
  });

  test('web login gating the API, without HOST, listens on every interface', () => {
    expect(resolveBindHost(WEB_LOGIN)).toEqual({
      hostname: '0.0.0.0',
      reason: 'api-gated',
      loopbackOnly: false,
    });
  });

  test('login UI without the API gate listens on loopback only', () => {
    expect(resolveBindHost({ ...WEB_LOGIN, ARCHON_WEB_AUTH_REQUIRED: 'false' })).toEqual({
      hostname: '127.0.0.1',
      reason: 'default',
      loopbackOnly: true,
    });
  });

  test('an explicit HOST wins over web login', () => {
    expect(resolveBindHost({ ...WEB_LOGIN, HOST: '127.0.0.1' })).toEqual({
      hostname: '127.0.0.1',
      reason: 'host-env',
      loopbackOnly: true,
    });
  });

  test('an explicit HOST wins without login', () => {
    expect(resolveBindHost({ HOST: '0.0.0.0' })).toEqual({
      hostname: '0.0.0.0',
      reason: 'host-env',
      loopbackOnly: false,
    });
  });

  test.each([
    { host: 'localhost', loopbackOnly: true },
    { host: '::1', loopbackOnly: true },
    { host: '::', loopbackOnly: false },
    { host: '192.168.1.20', loopbackOnly: false },
  ])('HOST=$host is loopback-only: $loopbackOnly', ({ host, loopbackOnly }) => {
    expect(resolveBindHost({ HOST: host }).loopbackOnly).toBe(loopbackOnly);
  });
});
