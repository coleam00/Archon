import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { firstJsonPayload, spyOnJsonStdout } from '../test-support/workflow-harness-output';
import { printRefusal } from './print-refusal';

let log: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;
let stdout: ReturnType<typeof spyOnJsonStdout>;
beforeEach(() => {
  log = spyOn(console, 'log').mockImplementation(() => {});
  error = spyOn(console, 'error').mockImplementation(() => {});
  stdout = spyOnJsonStdout();
});
afterEach(() => {
  for (const spy of [log, error, stdout]) spy.mockRestore();
});

const refusal = { code: 'unknown_run', message: 'No such run.', start: null };

test('prints one JSON shape, with fields beside the refusal, and exits as it does without --json', async () => {
  const print = { beside: { runId: 'r' }, text: 'Said otherwise', to: 'stdout' } as const;
  expect(await printRefusal(refusal, true, print)).toBe(await printRefusal(refusal, false, print));
  expect(JSON.parse(firstJsonPayload(stdout))).toEqual({ ok: false, runId: 'r', refusal });
  expect([log.mock.calls, error.mock.calls]).toEqual([[['Said otherwise']], []]);
});

test('without --json says the message on stderr', async () => {
  expect(Number(await printRefusal(refusal, undefined))).toBe(2);
  expect([log.mock.calls, error.mock.calls]).toEqual([[], [['Error: No such run.']]]);
});
