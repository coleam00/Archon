import { afterEach, expect, test } from 'bun:test';
import { ResourceStartDrainError } from '../workflows/resource-start-host';
import { drainFailureReasons, queuedStartDrainOf, undrainedHosts } from './queued-start-drain';

const KEYS = ['GH_ENTERPRISE_TOKEN', 'SCHEME_TOKEN'] as const;
const original = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));
afterEach(() => {
  for (const key of KEYS) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
});

test('drain failure reasons are redacted, nested ones included', () => {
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

test('a failed host is reported by its inner reasons, not drained', () => {
  const drain = queuedStartDrainOf({
    hostIds: ['a', 'b'],
    failures: [
      { hostId: 'b', error: new ResourceStartDrainError([{ error: new Error('clone failed') }]) },
    ],
  });
  expect(drain).toEqual({ hostIds: ['a'], failures: [{ hostId: 'b', error: 'clone failed' }] });
});

test('undrained hosts are the waiting hosts a drain neither drained nor failed, once each', () => {
  const drain = {
    hostIds: ['drained'],
    failures: [{ hostId: 'failed', error: 'x' }, { error: 'y' }],
  };
  expect(undrainedHosts(['drained', 'other', 'failed', 'other', 'last'], drain)).toEqual([
    'other',
    'last',
  ]);
});
