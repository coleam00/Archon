import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { TEST_RESULTS_ENV, withTestResults } from './test-results';

let printed: string[];
let log: ReturnType<typeof spyOn<Console, 'log'>>;
beforeEach(() => {
  printed = [];
  log = spyOn(console, 'log').mockImplementation(text => void printed.push(String(text)));
});
afterEach(() => {
  log.mockRestore();
  process.env[TEST_RESULTS_ENV] = '';
});

test('every owner with failures is listed, and the exit code stays the one the run gave', async () => {
  const code = await withTestResults(async results => {
    for (const owner of ['packages/a', '.archon/workflows']) {
      results.start(owner);
      results.addFailures(owner, [`✖ ${owner} x.test.ts > breaks: no`]);
      results.finish(owner);
    }
    return 7;
  });
  expect(code).toBe(7);
  expect(printed).toHaveLength(1);
  expect(printed[0]).toContain('✖ packages/a x.test.ts > breaks: no');
  expect(printed[0]).toContain('✖ .archon/workflows x.test.ts > breaks: no');
});

test('an owner that never finished fails the run and keeps the failures it had recorded', async () => {
  const code = await withTestResults(async results => {
    results.start('packages/a');
    results.addFailures('packages/a', ['✖ recorded before it died']);
    return 0;
  });
  expect(code).toBe(1);
  expect(printed[0]).toContain('✖ recorded before it died');
  expect(printed[0]).toContain('✖ packages/a: its test runner ended before it finished');
});

test('failures recorded before the run throws are still listed', async () => {
  const run = withTestResults(async results => {
    results.start('packages/a');
    results.addFailures('packages/a', ['✖ recorded first']);
    throw new Error('cannot go on');
  });
  await expect(run).rejects.toThrow('cannot go on');
  expect(printed[0]).toContain('✖ recorded first');
});

test('a nested runner records in the outermost one and prints nothing itself', async () => {
  const code = await withTestResults(async results => {
    results.start('packages/a');
    process.env[TEST_RESULTS_ENV] = results.env[TEST_RESULTS_ENV];
    const nested = await withTestResults(async inner => {
      inner.start('packages/a');
      inner.addFailures('packages/a', ['✖ from the nested runner']);
      inner.finish('packages/a');
      return 3;
    });
    expect(printed).toEqual([]);
    return nested;
  });
  expect(code).toBe(3);
  expect(printed[0].match(/✖/g)).toHaveLength(1);
});

test('a passing run prints nothing', async () => {
  const code = await withTestResults(async results => {
    results.start('packages/a');
    results.finish('packages/a');
    return 0;
  });
  expect(code).toBe(0);
  expect(printed).toEqual([]);
});
