import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ONLY_SKIPPED_ENV, ONLY_SKIPPED_INPUT } from './should-run-test-suite';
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
        'run-scheduled-tests': runPushOnly,
        'run-static': 'true',
        'run-windows-set': runPushOnly,
        'run-macos': runPushOnly,
        'run-windows-full-suite': runPushOnly,
        'run-docker-build': runPushOnly,
        'run-serve-binary': runPushOnly,
      },
    },
    ...Object.fromEntries(Object.entries(results).map(([job, result]) => [job, { result }])),
  };
}

const ALWAYS = ['static'];
/** The jobs a decision of the `changes` script selects. */
const SELECTED = [...GATED.keys()].filter(job => !ALWAYS.includes(job));
/** Every one of them skipped, as on a prose-only pull request. */
const decisionSkips = Object.fromEntries(SELECTED.map(job => [job, 'skipped']));
const PUSH_ONLY_OUTPUTS = [
  'run-scheduled-tests',
  'run-windows-set',
  'run-macos',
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
  test('reads the gated jobs from test.yml', () => {
    expect(GATED.get('test')).toEqual(['run-workspace-tests']);
    expect(GATED.get('test-scripts')).toEqual(['run-tests']);
    expect(GATED.get('scheduled-tests')).toEqual(['run-scheduled-tests']);
    expect(GATED.get('static')).toEqual(['run-static']);
    expect(GATED.has('changes')).toBe(false);
  });

  // An `if` the checker cannot read leaves its job ungated, so a typo shows here by name.
  test('the static checks come first, the Linux tests second, and the push-only jobs last', () => {
    const { jobs } = Bun.YAML.parse(WORKFLOW) as { jobs: Record<string, { needs: string[] }> };
    const ungated = jobs['test-suite'].needs.filter(job => !GATED.has(job));
    expect(ungated).toEqual(['changes']);
    const pushOnly = (job: string): boolean =>
      GATED.get(job)?.every(output => PUSH_ONLY_OUTPUTS.includes(output)) === true;
    const linuxTests = SELECTED.filter(job => !pushOnly(job));
    for (const job of SELECTED)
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
      'schedule-results',
      'scheduled-tests',
      'test-scripts-windows',
      'test-windows',
      'windows-schedule-tick',
    ]);
    for (const job of mainOnly) decided[job] = { result: 'skipped' };
    expect(testSuiteFailures(decided, GATED)).toEqual([]);
  });

  describe('a call for only what pull requests skip', () => {
    const LEFT_OUT = [
      'postgres-parity',
      'schema-upgrade',
      'static',
      'test',
      'test-scripts',
      'windows-set',
    ];
    const dispatched = (results: Record<string, string> = {}) => {
      const decided = needs('false', { ...allSuccess, ...results }, 'false', 'true');
      decided.changes.outputs = {
        ...decided.changes.outputs,
        'run-static': 'false',
        'run-windows-set': 'false',
      };
      return decided;
    };
    const leftOut = Object.fromEntries(LEFT_OUT.map(job => [job, 'skipped']));

    test('passes with exactly the jobs it leaves out skipped', () => {
      expect(testSuiteFailures(dispatched(leftOut), GATED)).toEqual([]);
    });

    test.each([...GATED.keys()].filter(job => !LEFT_OUT.includes(job)))(
      'fails when %s was skipped as well',
      job => {
        expect(testSuiteFailures(dispatched({ ...leftOut, [job]: 'skipped' }), GATED)).toEqual([
          `${job} finished with skipped`,
        ]);
      }
    );
  });

  test('a job gated on several decisions may skip only when every one of them is false', () => {
    const gated = new Map([['job', ['run-one', 'run-other']]]);
    const decided = (one: string, other: string): Record<string, NeedResult> => ({
      changes: { result: 'success', outputs: { 'run-one': one, 'run-other': other } },
      job: { result: 'skipped' },
    });
    expect(testSuiteFailures(decided('false', 'false'), gated)).toEqual([]);
    expect(testSuiteFailures(decided('false', 'true'), gated)).toEqual([
      'job finished with skipped',
    ]);
    expect(testSuiteFailures(decided('true', 'false'), gated)).toEqual([
      'job finished with skipped',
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
    // The `if` and the output that excuses a skip read the same input.
    expect(record(jobs.static).if).toBe(
      `\${{ !github.event.pull_request.draft && !inputs.${ONLY_SKIPPED_INPUT} }}`
    );
    expect(record(record(jobs.changes).outputs)['run-static']).toBe(
      `\${{ !inputs.${ONLY_SKIPPED_INPUT} }}`
    );
  });

  test('the deciding step passes the input a call sets', () => {
    const decision = jobSteps(record(jobs.changes)).find(step => step.id === 'decision');
    expect(record(decision?.env)[ONLY_SKIPPED_ENV]).toBe(`\${{ inputs.${ONLY_SKIPPED_INPUT} }}`);
  });

  // GitHub refuses the whole run at its start when a called job asks for more than the call
  // grants, and only someone starting before-merge.yml would see that.
  test('before-merge.yml asks for what pull requests skip and grants what the jobs need', () => {
    const beforeMerge = record(
      Bun.YAML.parse(
        readFileSync(resolve(import.meta.dir, '../.github/workflows/before-merge.yml'), 'utf8')
      )
    );
    const [call, ...others] = Object.values(record(beforeMerge.jobs)).map(record);
    expect(others).toEqual([]);
    expect(call.uses).toBe('./.github/workflows/test.yml');
    expect(call.with).toEqual({ [ONLY_SKIPPED_INPUT]: true });
    // The same group in both files is a deadlock.
    expect(beforeMerge.concurrency).toBeUndefined();

    const granted = record(call.permissions);
    const refused = Object.entries(jobs).flatMap(([id, job]) =>
      Object.entries(record(record(job).permissions ?? {})).flatMap(([scope, level]) =>
        granted[scope] === 'write' || granted[scope] === level ? [] : [`${id}: ${scope}`]
      )
    );
    expect(refused).toEqual([]);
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
      'schedule-results',
      'serve-binary',
      'test-scripts-windows',
      'test-windows',
      'windows-schedule-tick',
      'windows-set',
    ]);
    expect(GATED.get('windows-set')).toEqual(['run-windows-set']);
    expect(GATED.get('file-store-primitives-macos')).toEqual(['run-macos']);
    for (const id of ['test-scripts-windows', 'test-windows'])
      expect({ id, gate: GATED.get(id) }).toEqual({ id, gate: ['run-windows-full-suite'] });
    // A called workflow carries no `runs-on` here; both run with the scheduled-only checks.
    expect(GATED.get('schedule-results')).toEqual(['run-scheduled-tests']);
    expect(GATED.get('windows-schedule-tick')).toEqual(['run-scheduled-tests']);
    expect(GATED.get('serve-binary')).toEqual(['run-serve-binary']);
    expect(GATED.get('docker-build')).toEqual(['run-docker-build']);
  });

  test.each([
    'workspace-tests',
    'windows-set',
    'macos',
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
