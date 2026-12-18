import { expect, test } from 'bun:test';
import { loginReturnDestination } from './auth-navigation';

test('preserves the console run bookmark, including its query and fragment', () => {
  const returnTo = '/console/r/run-123?view=logs#node-2';
  expect(loginReturnDestination({ returnTo })).toBe(returnTo);
});

test('an MCP client sign-in returns to the consent page with its signed query', () => {
  const returnTo = '/oauth/consent?client_id=c&scope=operator%3Aread&sig=s';
  expect(loginReturnDestination({ returnTo })).toBe(returnTo);
});

test('direct login and invalid destinations return to the console overview', () => {
  for (const state of [
    undefined,
    null,
    {},
    { returnTo: 3 },
    { returnTo: 'https://example.com/console' },
    { returnTo: '//example.com/console' },
    { returnTo: '/login' },
    { returnTo: '/console/../login' },
  ]) {
    expect(loginReturnDestination(state)).toBe('/console');
  }
});
