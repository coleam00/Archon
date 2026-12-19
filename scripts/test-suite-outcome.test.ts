import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { jobGates, testSuiteFailures, type NeedResult } from './test-suite-outcome';

const SCRIPT = resolve(import.meta.dir, 'test-suite-outcome.ts');
const WORKFLOW = readFileSync(resolve(import.meta.dir, '../.github/workflows/test.yml'), 'utf8');
const GATED = jobGates(WORKFLOW);

/**
 * The needs context of a round: `changes` decided `runTests`, and every other decision follows
 * it unless the workspace or push-only decision is given, every other job as given. The pack
 * checks follow `runTests`, the scheduled-only files the push-only decision.
 */
function needs(
  runTests: string,
  results: Record<string, string>,
  runWorkspaceTests = runTests,
  runPushOnly = runTests
): Record<string, NeedResult> {
  return {
    changes: {
      result: 'success',
      outputs: {
        'run-tests': runTests,
        'run-workspace-tests': runWorkspaceTests,
        'run-pack-tests': runTests,
        'run-pack-fixtures': runTests,
        'run-scheduled-tests': runPushOnly,
        'run-full-matrix': runPushOnly,
        'run-windows-full-suite': runPushOnly,
        'run-docker-build': runPushOnly,
        'run-serve-binary': runPushOnly,
      },
    },
    ...Object.fromEntries(Object.entries(results).map(([job, result]) => [job, { result }])),
  };
}

/** Every gated job skipped, as on a prose-only pull request. */
const decisionSkips = Object.fromEntries([...GATED.keys()].map(job => [job, 'skipped']));
const ALWAYS = ['static'];
const PUSH_ONLY_OUTPUTS = [
  'run-scheduled-tests',
  'run-full-matrix',
  'run-windows-full-suite',
  'run-docker-build',
  'run-serve-binary',
];
const alwaysSuccess = Object.fromEntries(ALWAYS.map(job => [job, 'success']));
const allSuccess = {
  ...Object.fromEntries([...GATED.keys()].map(job => [job, 'success'])),
  ...alwaysSuccess,
};

describe('Test Suite aggregate outcome', () => {
  test('reads the gated jobs from test.yml; jobs that run for every event are not gated', () => {
    expect(GATED.get('test')).toEqual(['run-workspace-tests']);
    expect(GATED.get('test-scripts')).toEqual(['run-tests']);
    expect(GATED.get('test-pack')).toEqual(['run-pack-tests', 'run-pack-fixtures']);
    expect(GATED.get('scheduled-tests')).toEqual(['run-scheduled-tests']);
    expect(GATED.has('static')).toBe(false);
    expect(GATED.has('changes')).toBe(false);
  });

  // An `if` the checker cannot read leaves its job ungated, so a typo shows here by name.
  test('the static checks come first, the Linux tests second, and the push-only jobs last', () => {
    const { jobs } = Bun.YAML.parse(WORKFLOW) as { jobs: Record<string, { needs: string[] }> };
    const ungated = jobs['test-suite'].needs.filter(job => !GATED.has(job));
    expect(ungated).toEqual(['changes', 'static']);
    const pushOnly = (job: string): boolean =>
      GATED.get(job)?.every(output => PUSH_ONLY_OUTPUTS.includes(output)) === true;
    const linuxTests = [...GATED.keys()].filter(job => !pushOnly(job));
    for (const job of GATED.keys())
      expect({ job, needs: jobs[job].needs }).toEqual({
        job,
        needs: pushOnly(job) ? ['changes', 'static', ...linuxTests] : ['changes', 'static'],
      });
  });

  test('a job an earlier failure kept from running is told apart from the failure', () => {
    const results = {
      ...allSuccess,
      static: 'failure',
      test: 'skipped',
      'docker-build': 'skipped',
    };
    expect(testSuiteFailures(needs('true', results), GATED).sort()).toEqual([
      'docker-build did not run: a job before it failed',
      'static finished with failure',
      'test did not run: a job before it failed',
    ]);
  });

  test('passes when every job succeeds', () => {
    expect(testSuiteFailures(needs('true', allSuccess), GATED)).toEqual([]);
  });

  test('passes a decision that skips the gated jobs', () => {
    const results = { ...decisionSkips, ...alwaysSuccess };
    expect(testSuiteFailures(needs('false', results), GATED)).toEqual([]);
  });

  test.each(
    ALWAYS.flatMap(job => ['failure', 'cancelled', 'skipped'].map(result => [job, result]))
  )('fails always-run %s with %s even when the gated jobs skip', (job, result) => {
    expect(
      testSuiteFailures(
        needs('false', { ...decisionSkips, ...alwaysSuccess, [job]: result }),
        GATED
      )
    ).toEqual([`${job} finished with ${result}`]);
  });

  test('passes the workspace shards skipped on their own decision while the suite runs', () => {
    const results = { ...allSuccess, test: 'skipped' };
    expect(testSuiteFailures(needs('true', results, 'false'), GATED)).toEqual([]);
  });

  test('passes a pull request that leaves the push-only jobs to the push', () => {
    const pushOnly = [...GATED].flatMap(([job, outputs]) =>
      outputs.every(output => PUSH_ONLY_OUTPUTS.includes(output)) ? [job] : []
    );
    const results = {
      ...allSuccess,
      ...Object.fromEntries(pushOnly.map(job => [job, 'skipped'])),
    };
    expect(testSuiteFailures(needs('true', results, 'true', 'false'), GATED)).toEqual([]);
  });

  test('passes a push to dev, which skips the whole Windows suite and the scheduled-only files', () => {
    const decided = needs('true', allSuccess);
    decided.changes.outputs = {
      ...decided.changes.outputs,
      'run-windows-full-suite': 'false',
      'run-scheduled-tests': 'false',
    };
    const mainOnly = [...GATED].flatMap(([job, outputs]) =>
      outputs.every(
        output => output === 'run-windows-full-suite' || output === 'run-scheduled-tests'
      )
        ? [job]
        : []
    );
    expect(mainOnly.sort()).toEqual([
      'scheduled-tests',
      'test-pack-windows',
      'test-scripts-windows',
      'test-windows',
      'windows-schedule-tick',
    ]);
    for (const job of mainOnly) decided[job] = { result: 'skipped' };
    expect(testSuiteFailures(decided, GATED)).toEqual([]);
  });

  test('a job gated on several decisions may skip only when every one of them is false', () => {
    const decided = (tests: string, fixtures: string): Record<string, NeedResult> => {
      const round = needs('true', { ...allSuccess, 'test-pack': 'skipped' });
      round.changes.outputs = {
        ...round.changes.outputs,
        'run-pack-tests': tests,
        'run-pack-fixtures': fixtures,
      };
      return round;
    };
    expect(testSuiteFailures(decided('false', 'false'), GATED)).toEqual([]);
    expect(testSuiteFailures(decided('false', 'true'), GATED)).toEqual([
      'test-pack finished with skipped',
    ]);
    expect(testSuiteFailures(decided('true', 'false'), GATED)).toEqual([
      'test-pack finished with skipped',
    ]);
  });

  test('fails the workspace shards skipped when their decision said to run them', () => {
    const results = { ...allSuccess, test: 'skipped' };
    expect(testSuiteFailures(needs('true', results, 'true'), GATED)).toEqual([
      'test finished with skipped',
    ]);
  });

  test.each(['', 'maybe'])('fails an invalid workspace decision %j', value => {
    expect(testSuiteFailures(needs('true', allSuccess, value), GATED)).toEqual([
      `changes finished with success and run-workspace-tests=${value}`,
    ]);
  });

  test('fails a gated job skipped when the decision said to run it', () => {
    const results = { ...allSuccess, 'docker-build': 'skipped' };
    expect(testSuiteFailures(needs('true', results), GATED)).toEqual([
      'docker-build finished with skipped',
    ]);
  });

  test.each(['failure', 'cancelled'])('fails a gated job that finished with %s', result => {
    const results = { ...allSuccess, 'docker-build': result };
    expect(testSuiteFailures(needs('true', results), GATED)).toEqual([
      `docker-build finished with ${result}`,
    ]);
  });

  test('fails when the decision itself did not succeed or wrote no decision', () => {
    const failed = { ...needs('false', decisionSkips), changes: { result: 'failure' } };
    expect(testSuiteFailures(failed, GATED).sort()).toEqual(
      [...new Set([...GATED.values()].flat())]
        .map(output => `changes finished with failure and ${output}=undefined`)
        .sort()
    );
    expect(testSuiteFailures(needs('', decisionSkips, 'false', 'false'), GATED)).toEqual([
      'changes finished with success and run-tests=',
      'changes finished with success and run-pack-tests=',
      'changes finished with success and run-pack-fixtures=',
    ]);
  });

  test('the script exits non-zero when CI hands it a failing always-run job', () => {
    const result = Bun.spawnSync(['bun', SCRIPT], {
      env: {
        ...process.env,
        NEEDS: JSON.stringify(needs('false', { ...decisionSkips, static: 'failure' })),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain('static finished with failure');
  });
});

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected a workflow mapping');
  }
  return Object.fromEntries(Object.entries(value));
}

const jobs = record(record(Bun.YAML.parse(WORKFLOW)).jobs);
function jobSteps(job: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(job.steps)) throw new Error('Expected workflow steps');
  return job.steps.map(record);
}

describe('CI wiring', () => {
  test('static runs independently of the selector', () => {
    expect(record(jobs.static).needs).toBeUndefined();
    expect(record(jobs.static).if).toBe('${{ !github.event.pull_request.draft }}');
  });

  // An undeclared or misspelled output reads as empty, and a step gated on it skips while the
  // job, and so the aggregate, stays green.
  // A pull request leaves these to the push unless its change selects them. An ungated job on
  // another OS would put its queue time back on every pull request.
  test('every job off Linux, and both builds, run only on a push-only decision', () => {
    const offLinux = Object.keys(jobs).filter(id => {
      const job = record(jobs[id]);
      const os = record(record(job.strategy ?? {}).matrix ?? {}).os ?? job['runs-on'];
      return JSON.stringify(os) !== '"ubuntu-latest"';
    });
    expect(offLinux.sort()).toEqual([
      'file-store-primitives-macos',
      'serve-binary',
      'test-pack-windows',
      'test-scripts-windows',
      'test-windows',
      'windows-schedule-tick',
      'windows-set',
    ]);
    for (const id of ['file-store-primitives-macos', 'windows-set'])
      expect({ id, gate: GATED.get(id) }).toEqual({ id, gate: ['run-full-matrix'] });
    for (const id of ['test-pack-windows', 'test-scripts-windows', 'test-windows'])
      expect({ id, gate: GATED.get(id) }).toEqual({ id, gate: ['run-windows-full-suite'] });
    // A called workflow carries no `runs-on` here; it runs on Windows with the scheduled-only checks.
    expect(GATED.get('windows-schedule-tick')).toEqual(['run-scheduled-tests']);
    expect(GATED.get('serve-binary')).toEqual(['run-serve-binary']);
    expect(GATED.get('docker-build')).toEqual(['run-docker-build']);
  });

  test.each([
    'workspace-tests',
    'pack-tests',
    'pack-fixtures',
    'full-matrix',
    'windows-full-suite',
    'scheduled-tests',
    'docker-build',
    'serve-binary',
  ])('publishes the %s decision from the deciding step', mode => {
    const output = `run-${mode}`;
    const variable = output.replaceAll('-', '_');
    const changes = record(jobs.changes);
    expect(record(changes.outputs)[output]).toBe(`\${{ steps.decision.outputs.${output} }}`);
    const decision = jobSteps(changes).find(step => step.id === 'decision');
    expect(decision?.run).toContain(
      `${variable}=$(bun scripts/should-run-test-suite.ts --${mode})`
    );
    expect(decision?.run).toContain(`echo "${output}=$${variable}" >> "$GITHUB_OUTPUT"`);
  });
});
