import { afterEach, expect, test } from 'bun:test';
import { ResourceStartDrainError } from '../workflows/resource-start-drain-error';
import {
  drainFailureReasons,
  queuedStartDrainOf,
  reportedDrain,
  undrainedHosts,
} from './queued-start-drain';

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
    refusedStarts: [],
    retryingStarts: [],
    failures: [
      { hostId: 'b', error: new ResourceStartDrainError([{ error: new Error('clone failed') }]) },
    ],
  });
  expect(drain).toEqual({
    hostIds: ['a'],
    refusedStarts: [],
    retryingStarts: [],
    failures: [{ hostId: 'b', error: 'clone failed' }],
  });
});

test('a drain that throws is a reported failure that drained no host, redacted', async () => {
  process.env.SCHEME_TOKEN = 'scheme-secret';
  expect(
    await reportedDrain(async () => {
      throw new Error('no host with scheme-secret');
    })
  ).toEqual({
    hostIds: [],
    refusedStarts: [],
    retryingStarts: [],
    failures: [{ notRun: true, error: 'no host with [REDACTED]' }],
  });
  const ran = { hostIds: ['a'], refusedStarts: [], retryingStarts: [], failures: [] };
  expect(await reportedDrain(async () => ran)).toEqual(ran);
});

test('a refused start is reported with its retry, and only the other failures of its host are left to drain again', () => {
  const start = {
    startId: null,
    receiptId: 'r-1',
    bindingId: 'timer',
    hostId: 'a',
    workflow: 'hello',
    itemKey: null,
    reason: 'launch_preparation_failed',
    reasonText: 'gone',
    retryable: true,
  };
  const refusal = { receiptId: 'r-1', error: new Error('gone'), refused: true as const };
  const report = (rest: { error: unknown }[]) =>
    queuedStartDrainOf({
      hostIds: ['a'],
      retryingStarts: [],
      refusedStarts: [start],
      failures: [{ hostId: 'a', error: new ResourceStartDrainError([refusal, ...rest]) }],
    });

  expect(report([])).toMatchObject({ hostIds: ['a'], refusedStarts: [start], failures: [] });
  const both = report([{ error: new Error('clone failed') }]);
  expect(both.hostIds).toEqual([]);
  expect(both.failures).toEqual([{ hostId: 'a', error: 'clone failed' }]);
  expect(both.refusedStarts[0]?.lines.join('\n')).toContain(
    'archon start retry --start r-1 --binding timer'
  );
});

test('undrained hosts are the waiting hosts a drain neither drained nor failed, once each', () => {
  const drain = {
    hostIds: ['drained'],
    refusedStarts: [],
    retryingStarts: [],
    failures: [{ hostId: 'failed', error: 'x' }, { error: 'y' }],
  };
  expect(undrainedHosts(['drained', 'other', 'failed', 'other', 'last'], drain)).toEqual([
    'other',
    'last',
  ]);
});
