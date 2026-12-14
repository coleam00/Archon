import { expect, test } from 'bun:test';
import { parseAllowlist } from './allowlist';

test.each<[string, string | undefined, string | undefined, boolean, boolean]>([
  ['unset is open', undefined, 'anyone', true, false],
  ['blank is open', '  ', 'anyone', true, false],
  ['a listed id is allowed', ' alice , bob ', 'bob', true, false],
  ['an unlisted id is refused', 'alice,bob', 'carol', false, false],
  ['no sender is refused when a list is set', 'alice', undefined, false, false],
  ['a padded sender is refused', 'alice', ' alice ', false, false],
  ['a list naming no id refuses everyone', ' , ', 'alice', false, true],
])('%s', (_, value, sender, allowed, misconfigured) => {
  const allowlist = parseAllowlist(value);
  expect(allowlist.allows(sender)).toBe(allowed);
  expect(allowlist.misconfigured).toBe(misconfigured);
});

test('normalize applies to listed ids and senders alike', () => {
  const allowlist = parseAllowlist('Octocat', id => id.toLowerCase());
  expect(allowlist.allows('OCTOCAT')).toBe(true);
});
