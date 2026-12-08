import { afterEach, expect, test } from 'bun:test';
import { drainFailureReasons } from './install-hosts';

const original = process.env.GH_ENTERPRISE_TOKEN;
afterEach(() => {
  if (original === undefined) delete process.env.GH_ENTERPRISE_TOKEN;
  else process.env.GH_ENTERPRISE_TOKEN = original;
});

test('drain failure reasons reach the terminal redacted, nested ones included', () => {
  process.env.GH_ENTERPRISE_TOKEN = 'entsecret123';
  const reasons = drainFailureReasons([
    new AggregateError([new Error('clone https://tok123@github.com/o/r.git failed')]),
    new Error('auth failed with entsecret123 and ghs_ABCDEFGHIJKLMNOPQRSTUV'),
  ]);
  expect(reasons).toBe(
    'clone https://***@github.com/o/r.git failed; auth failed with [REDACTED] and [REDACTED]'
  );
});
