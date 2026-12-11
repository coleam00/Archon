import { afterEach, expect, test } from 'bun:test';
import { drainFailureReasons } from './install-hosts';

const KEYS = ['GH_ENTERPRISE_TOKEN', 'SCHEME_TOKEN'] as const;
const original = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));
afterEach(() => {
  for (const key of KEYS) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
});

test('drain failure reasons reach the terminal redacted, nested ones included', () => {
  process.env.GH_ENTERPRISE_TOKEN = 'entsecret123';
  const reasons = drainFailureReasons([
    new AggregateError([new Error('clone https://tok123@github.com/o/r.git failed')]),
    new Error('auth failed with entsecret123 and ghs_ABCDEF'),
  ]);
  expect(reasons).toBe(
    'clone https://***@github.com/o/r.git failed; auth failed with [REDACTED] and [REDACTED]'
  );
});

test('a URL is masked before a secret equal to its scheme is replaced', () => {
  process.env.SCHEME_TOKEN = 'https';
  const reasons = drainFailureReasons([
    new Error('clone https://user:p/wsecret@git.example/a failed'),
  ]);
  expect(reasons).toContain('failed');
  expect(reasons).not.toContain('wsecret');
});
