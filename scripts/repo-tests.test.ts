/**
 * `planRequestedRuns` decides where `bun run test <path>` actually runs. The behaviour
 * worth protecting is that an argument naming no owner produces no run at all: answering
 * a mistyped path with a full green suite is the bug this runner exists to remove.
 */
import { describe, expect, test } from 'bun:test';
import { join, relative } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { trackTempRoots } from '@archon/paths/test-utils';
import { bunTestCommand, bunTestEnv } from './bun-test-command';
import {
  planRequestedRuns,
  planShard,
  planStepCommand,
  planStepPackages,
  ROOT_TEST_PLAN,
  type RootTestStep,
  PACKAGE_TEST_RUNNER,
  rootStepSelectors,
  testSetRuns,
  testSetFiles,
} from './repo-tests';
import { workspacePackages } from './type-check';
import {
  POSTGRES_TEST_DIRECTIVE,
  SCHEDULED_TEST_DIRECTIVE,
  WINDOWS_TEST_DIRECTIVE,
} from './package-test-groups';

const REPO_ROOT = join(import.meta.dir, '..');
const fromRoot = (path: string): string => join(REPO_ROOT, path);

describe('planRequestedRuns', () => {
  test('places a path inside a package with that package', () => {
    const runs = planRequestedRuns([fromRoot('packages/paths/src/skills.test.ts')]);

    expect(runs).toHaveLength(1);
    expect(runs[0].owner.label).toBe('packages/paths');
    expect(runs[0].owner.cwd).toBe(fromRoot('packages/paths'));
    expect(runs[0].args).toEqual(['src/skills.test.ts']);
  });

  test('reads a relative path against the repository root', () => {
    const relativePath = relative(REPO_ROOT, fromRoot('packages/paths/src/skills.test.ts'));

    expect(planRequestedRuns([relativePath])[0].args).toEqual(['src/skills.test.ts']);
  });

  test('keeps a root-owned path at the repository root', () => {
    const runs = planRequestedRuns([fromRoot('scripts/test-inventory.test.ts')]);

    expect(runs).toHaveLength(1);
    expect(runs[0].owner.cwd).toBe(REPO_ROOT);
    expect(runs[0].args).toEqual(['./scripts/test-inventory.test.ts']);
  });

  test.each(['scripts', 'scripts/', '.archon/workflows'])(
    'routes the root-owned directory %s',
    selector => {
      expect(planRequestedRuns([selector])).toEqual([
        {
          owner: { label: 'the repository root', cwd: REPO_ROOT },
          args: [`./${selector.replace(/\/$/, '')}`],
        },
      ]);
    }
  );

  test.each([
    'scriptsx',
    'scripts-other/',
    'scripts-other/example.test.ts',
    '.archon/scriptsx',
    '.archon/scripts-other/',
    '.archon/scripts-other/example.test.ts',
  ])('rejects the sibling-prefix selector %s', selector => {
    expect(planRequestedRuns([selector])).toEqual([]);
  });

  test('plans one run per owner, in the order the owners were named', () => {
    const runs = planRequestedRuns([
      fromRoot('packages/isolation/src/resolver.test.ts'),
      fromRoot('packages/paths/src/skills.test.ts'),
      fromRoot('packages/isolation/src/pr-state.test.ts'),
    ]);

    expect(runs.map((run): string => run.owner.label)).toEqual([
      'packages/isolation',
      'packages/paths',
    ]);
    expect(runs[0].args).toEqual(['src/resolver.test.ts', 'src/pr-state.test.ts']);
    expect(runs[1].args).toEqual(['src/skills.test.ts']);
  });

  test('forwards flags and substring filters to the owner the paths named', () => {
    const runs = planRequestedRuns([
      '--bail',
      '-t',
      'resolveSkillDirectories',
      fromRoot('packages/paths/src/skills.test.ts'),
    ]);

    expect(runs).toHaveLength(1);
    expect(runs[0].args).toEqual(['--bail', '-t', 'resolveSkillDirectories', 'src/skills.test.ts']);
  });

  test('forwards an unplaced argument to every owner the paths named', () => {
    const runs = planRequestedRuns([
      '--bail',
      fromRoot('packages/isolation/src/resolver.test.ts'),
      fromRoot('packages/paths/src/skills.test.ts'),
    ]);

    expect(runs.map((run): string => run.owner.label)).toEqual([
      'packages/isolation',
      'packages/paths',
    ]);
    expect(runs[0].args).toEqual(['--bail', 'src/resolver.test.ts']);
    expect(runs[1].args).toEqual(['--bail', 'src/skills.test.ts']);
  });

  for (const option of ['-t', '--test-name-pattern']) {
    test.each(['scripts', '.archon/scripts'])(
      `forwards ${option} value %s unchanged to root and package owners`,
      pattern => {
        const runs = planRequestedRuns([
          'scripts/pack-scripts-validation.test.ts',
          option,
          pattern,
          'packages/paths/src/archon-paths.test.ts',
        ]);

        expect(runs.map(run => run.args)).toEqual([
          ['./scripts/pack-scripts-validation.test.ts', option, pattern],
          [option, pattern, 'src/archon-paths.test.ts'],
        ]);
        expect(planRequestedRuns([option, pattern])).toEqual([]);
      }
    );
  }

  test.each(['--changed', '--changed=HEAD', '--parallel=2', '--bail=1'])(
    '%s preserves the following selector for package and root routing',
    option => {
      expect(planRequestedRuns([option, 'packages/paths/src/skills.test.ts'])[0].args).toEqual([
        option,
        'src/skills.test.ts',
      ]);
      expect(planRequestedRuns([option, 'scripts/package-tests.test.ts'])[0].args).toEqual([
        option,
        './scripts/package-tests.test.ts',
      ]);
    }
  );

  test('plans no run when no argument names an owner', () => {
    expect(planRequestedRuns(['some/where/nope.test.ts'])).toEqual([]);
    expect(planRequestedRuns(['logger'])).toEqual([]);
    expect(planRequestedRuns([fromRoot('packages/not-a-workspace/src/x.test.ts')])).toEqual([]);
    expect(planRequestedRuns([fromRoot('../outside-the-repo.test.ts')])).toEqual([]);
    // A bare package directory reaches the same outcome down a different branch: the
    // package exists, but there is no selector after it for `bun test` to run.
    expect(planRequestedRuns([fromRoot('packages/paths')])).toEqual([]);
  });
});

describe('testSetFiles', () => {
  const track = trackTempRoots();

  test('selects the marked test files of every package and root test directory, and no others', () => {
    const root = track(mkdtempSync(join(tmpdir(), 'windows-set-')));
    const write = (path: string, source: string): void => {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), source);
    };
    write('packages/a/package.json', '{}');
    write('packages/a/src/marked.test.ts', `${WINDOWS_TEST_DIRECTIVE}\n`);
    write('packages/a/src/unmarked.test.ts', '');
    write('packages/a/src/scheduled.test.ts', `${SCHEDULED_TEST_DIRECTIVE}\n`);
    write('packages/a/src/postgres.test.ts', `${POSTGRES_TEST_DIRECTIVE}\n`);
    write('scripts/marked.test.ts', `${WINDOWS_TEST_DIRECTIVE}\n`);
    write('.archon/workflows/pack/stage/marked.test.ts', `${WINDOWS_TEST_DIRECTIVE}\n`);

    expect(testSetFiles('windows', root)).toEqual([
      '.archon/workflows/pack/stage/marked.test.ts',
      'packages/a/src/marked.test.ts',
      'scripts/marked.test.ts',
    ]);
    expect(testSetFiles('scheduled', root)).toEqual(['packages/a/src/scheduled.test.ts']);
    expect(testSetFiles('postgres', root)).toEqual(['packages/a/src/postgres.test.ts']);
  });
});

describe('testSetRuns', () => {
  const track = trackTempRoots();

  test('runs each package through its runner, and each root directory in its own process', () => {
    const root = track(mkdtempSync(join(tmpdir(), 'windows-runs-')));
    mkdirSync(join(root, 'packages/a'), { recursive: true });
    writeFileSync(
      join(root, 'packages/a/package.json'),
      JSON.stringify({ scripts: { test: PACKAGE_TEST_RUNNER } })
    );
    const runs = testSetRuns(
      ['packages/a/src/x.test.ts', 'packages/a/src/y.test.ts', 'scripts/s.test.ts'],
      'scheduled',
      root
    );
    expect(runs.map(({ owner, args }) => ({ label: owner.label, args }))).toEqual([
      { label: 'packages/a', args: ['--scheduled'] },
      { label: 'scripts', args: ['./scripts/s.test.ts'] },
    ]);
  });

  test('refuses a package whose test script cannot select the set', () => {
    const root = track(mkdtempSync(join(tmpdir(), 'windows-runs-')));
    mkdirSync(join(root, 'packages/a'), { recursive: true });
    writeFileSync(
      join(root, 'packages/a/package.json'),
      JSON.stringify({ scripts: { test: 'bun test src/a.test.ts && bun test src/b.test.ts' } })
    );
    expect(() => testSetRuns(['packages/a/src/a.test.ts'], 'windows', root)).toThrow(
      'the only runner that selects them'
    );
  });
});

describe('planShard', () => {
  test.each(['cli', 'core', 'packages', 'scripts'] as const)(
    '--plan %s selects that shard',
    shard => {
      expect(planShard(['--plan', shard])).toBe(shard);
    }
  );

  test.each([[['--plan', 'nope']], [['--plan']], [['--plan', 'scripts', 'scripts/']]])(
    'rejects the malformed request %j',
    requested => {
      expect(() => planShard(requested)).toThrow(
        'Usage: bun run test --plan <cli|core|packages|scripts>'
      );
    }
  );

  test.each([[[]], [['scripts/']], [['-t', '--plan']]])('leaves %j to the router', requested => {
    expect(planShard(requested)).toBeUndefined();
  });
});

describe('planStepCommand', () => {
  test('the workspace steps together run every tested package exactly once', () => {
    const steps: readonly RootTestStep[] = ROOT_TEST_PLAN;
    const planned = steps.flatMap(step =>
      step.kind === 'root' ? [] : planStepPackages(step).map(({ name }) => name)
    );
    const tested = workspacePackages().filter(({ scripts }) => scripts?.test !== undefined);
    expect(planned.sort()).toEqual(tested.map(({ name }) => name).sort());
  });

  test('a step that names a missing package is refused, not run as a bare `bun test`', () => {
    expect(() =>
      planStepCommand({ kind: 'workspace', shard: 'cli', package: '@archon/renamed' })
    ).toThrow('matches no package');
  });

  const track = trackTempRoots();

  test('a root step names its other files when one of its files is scheduled-only', () => {
    const root = track(mkdtempSync(join(tmpdir(), 'root-step-')));
    mkdirSync(join(root, 'scripts'));
    writeFileSync(join(root, 'scripts/a.test.ts'), '');
    const step = { kind: 'root', shard: 'scripts', selectors: ['./scripts/'] } as const;
    expect(rootStepSelectors(step, root)).toEqual(['./scripts/']);

    writeFileSync(join(root, 'scripts/slow.test.ts'), `${SCHEDULED_TEST_DIRECTIVE}\n`);
    expect(rootStepSelectors(step, root)).toEqual(['./scripts/a.test.ts']);
  });

  test('a failed package and a killed runner leave the others running, and both are listed', () => {
    const root = track(mkdtempSync(join(tmpdir(), 'plan-step-')));
    const write = (path: string, source: string): void => {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), source);
    };
    const runner = `bun run ${JSON.stringify(fromRoot('scripts/package-tests.ts').replaceAll('\\', '/'))}`;
    const pack = (name: string, script: string): void =>
      write(`packages/${name}/package.json`, JSON.stringify({ name, scripts: { test: script } }));
    write('package.json', JSON.stringify({ name: 'root', workspaces: ['packages/*'] }));
    pack('fails', runner);
    write(
      'packages/fails/src/a.test.ts',
      `import { test } from 'bun:test';\ntest('breaks', () => { throw new Error('expected'); });`
    );
    pack('dies', 'bun die.ts');
    write('packages/dies/die.ts', `process.kill(process.pid, 'SIGKILL');`);
    pack('later', runner);
    write(
      'packages/later/src/a.test.ts',
      `import { test } from 'bun:test';\nimport { writeFileSync } from 'node:fs';\ntest('ends', async () => { await Bun.sleep(1500); writeFileSync('ended', ''); });`
    );
    write(
      'run.ts',
      `import { runPlanStep } from ${JSON.stringify(fromRoot('scripts/repo-tests.ts'))};
       import { withTestResults } from ${JSON.stringify(fromRoot('scripts/test-results.ts'))};
       const step = { kind: 'workspaces', shard: 'packages' };
       process.exitCode = await withTestResults(results => runPlanStep(step, results, ${JSON.stringify(root)}));`
    );

    const result = Bun.spawnSync([process.execPath, join(root, 'run.ts')], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(result.exitCode).not.toBe(0);
    expect(existsSync(join(root, 'packages/later/ended'))).toBe(true);
    const list = result.stdout.toString().split('=== Failing tests ===')[1];
    expect(list.match(/✖/g)).toHaveLength(2);
    expect(list).toContain('✖ fails ');
    expect(list).toContain('a.test.ts > breaks');
    expect(list).toContain('✖ packages/dies: its test runner ended before it finished');
  });
});

/**
 * `planRequestedRuns` above decides where a run goes. These cover what the script does with
 * that plan, which is the half that enforces the invariant rather than describing it.
 *
 * Each assertion fails on a one-line regression: returning 0 from the zero-owner branch
 * answers a mistyped path with success, which is the defect this runner exists to remove,
 * and dropping the first failure's code turns a failing suite into a green run.
 *
 * `runPlan`'s loop shares that propagation shape, but exercising it would run every suite
 * in the repository. It stays uncovered here by choice, not by oversight.
 */
describe('repo-tests exit codes', () => {
  const SCRIPT = fromRoot('scripts/repo-tests.ts');
  const invoke = (args: string[]): { exitCode: number | null; stderr: string; stdout: string } => {
    const result = Bun.spawnSync(['bun', SCRIPT, ...args], {
      cwd: REPO_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return {
      exitCode: result.exitCode,
      stderr: result.stderr.toString(),
      stdout: result.stdout.toString(),
    };
  };

  test('exits non-zero and names what it accepts when no argument routes', () => {
    const { exitCode, stderr } = invoke(['some/where/nope.test.ts']);

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('No argument named a test path this runner can place');
  });

  test('unroutable diagnostics exclude option values', () => {
    for (const options of [
      ['--define', 'API_KEY="probe-secret"'],
      ['--define=API_KEY="probe-secret"'],
    ]) {
      const { exitCode, stdout, stderr } = invoke([...options, 'unmatched']);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain('unmatched');
      expect(stdout + stderr).not.toContain('probe-secret');
      expect(stdout + stderr).not.toContain('--define');
    }
  });

  for (const options of [['--shard=2/2'], ['--shard', '2/2']]) {
    test(`rejects sharding across owners before starting children: ${options.join(' ')}`, () => {
      const { exitCode, stdout, stderr } = invoke([
        ...options,
        'packages/paths/src/skills.test.ts',
        'scripts/bun-test-command.test.ts',
      ]);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain('Sharding requires one test owner');
      expect(stderr).toContain('packages/paths');
      expect(stderr).toContain('the repository root');
      expect(stdout).toBe('');
      expect(stderr).not.toContain('bun test v');
    });
  }

  test('exits non-zero with the usage for an unknown plan shard', () => {
    const { exitCode, stderr } = invoke(['--plan', 'nope']);

    expect(exitCode).toBe(1);
    expect(stderr).toContain('Usage: bun run test --plan <cli|core|packages|scripts>');
  });

  test('propagates a failing run instead of reporting success', () => {
    // A real file so the argument routes, plus a filter `bun test` cannot match, so the
    // child exits non-zero and the runner has a real failure to carry back.
    const { exitCode } = invoke([
      fromRoot('packages/paths/src/skills.test.ts'),
      '-t',
      'no-such-test-name-exists',
    ]);

    expect(exitCode).not.toBe(0);
  });

  test('single-owner sharding preserves native execution', () => {
    const { exitCode, stdout } = invoke(['--shard=1/1', 'packages/paths/src/skills.test.ts']);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('◀ @archon/paths ./src/skills.test.ts');
  });

  test('exits 0 when the routed run passes', () => {
    const { exitCode, stdout } = invoke([fromRoot('packages/paths/src/skills.test.ts')]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain('◀ @archon/paths ./src/skills.test.ts');
  });
});

for (const option of ['coverage-dir', 'reporter-outfile', 'path-ignore-patterns', 'timings']) {
  test(`root routing preserves --${option} path values`, () => {
    for (const value of [
      'packages/paths/src/skills.test.ts',
      'scripts/test-inventory.test.ts',
      '.archon/scripts/',
    ]) {
      expect(
        planRequestedRuns([`--${option}`, value, 'scripts/test-inventory.test.ts']).map(
          run => run.args
        )
      ).toEqual([[`--${option}`, value, './scripts/test-inventory.test.ts']]);
      expect(planRequestedRuns([`--${option}`, value])).toEqual([]);
      expect(
        planRequestedRuns([`--${option}`, value, 'packages/paths/src/skills.test.ts']).map(
          run => run.args
        )
      ).toEqual([[`--${option}`, value, 'src/skills.test.ts']]);
    }
  });
}

const track = trackTempRoots();
for (const owner of ['package', 'root'] as const) {
  for (const scenario of ['explicit-pass', 'empty-shard', 'unchanged-name-filter'] as const) {
    if (owner === 'root' && scenario === 'explicit-pass') continue;
    test(`JUnit preserves native zero-file success: ${owner}, ${scenario}`, () => {
      const root = track(mkdtempSync(join(tmpdir(), 'zero-file-junit-')));
      const cwd = owner === 'package' ? fromRoot('packages/paths') : REPO_ROOT;
      const selector =
        owner === 'package' ? 'src/skills.test.ts' : './scripts/bun-test-command.test.ts';
      const args =
        scenario === 'explicit-pass'
          ? [selector.replace('.test.ts', '-unmatched.test.ts'), '--pass-with-no-tests']
          : scenario === 'empty-shard'
            ? [selector, '--shard=2/2']
            : [selector, '--changed', '-t', 'resolveSkillDirectories'];
      const nativeReport = join(root, 'native.xml');
      const native = Bun.spawnSync(
        bunTestCommand([...args, '--reporter=junit', `--reporter-outfile=${nativeReport}`]),
        { cwd, env: bunTestEnv(), stdout: 'pipe', stderr: 'pipe' }
      );
      expect(native.exitCode).toBe(0);
      expect(existsSync(nativeReport)).toBe(false);

      const entryPoints =
        owner === 'package'
          ? [
              { cwd, args },
              {
                cwd: REPO_ROOT,
                args: [`packages/paths/${args[0]}`, ...args.slice(1)],
              },
            ]
          : [{ cwd, args }];
      for (const [index, entry] of entryPoints.entries()) {
        const report = join(root, `wrapped-${index}.xml`);
        const wrapped = Bun.spawnSync(
          ['bun', 'run', 'test', ...entry.args, '--reporter=junit', `--reporter-outfile=${report}`],
          { cwd: entry.cwd, env: bunTestEnv(), stdout: 'pipe', stderr: 'pipe' }
        );
        expect(wrapped.exitCode).toBe(native.exitCode);
        const xml = readFileSync(report, 'utf8');
        expect(xml).toMatch(/<testsuites[^>]*tests="0"/);
        expect(xml).toMatch(/<testsuites[^>]*errors="0"/);
        expect(wrapped.stderr.toString()).toContain('Bun exited 0 without a JUnit report');
      }
    });
  }
}

for (const second of ['package', 'root']) {
  test(`root JUnit retains earlier owners before a ${second} owner`, () => {
    const root = track(mkdtempSync(join(tmpdir(), 'root-junit-')));
    const report = join(root, 'combined.xml');
    const secondFile =
      second === 'package'
        ? 'packages/plugin-manifest/src/index.test.ts'
        : 'scripts/bun-test-command.test.ts';
    const result = Bun.spawnSync(
      [
        'bun',
        fromRoot('scripts/repo-tests.ts'),
        'packages/paths/src/skills.test.ts',
        secondFile,
        '--reporter=junit',
        '--reporter-outfile',
        second === 'root' ? relative(REPO_ROOT, report) : report,
      ],
      { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' }
    );
    expect(result.exitCode).toBe(0);
    const xml = readFileSync(report, 'utf8');
    expect(xml).toContain('<testcase name="returns empty paths and missing for undefined input"');
    expect(xml).toContain(
      second === 'package'
        ? 'accepts comparator ranges on full versions'
        : 'sets the default per-test budget'
    );
    expect(xml.match(/<\?xml/g)).toHaveLength(1);
    expect(xml).toMatch(/<testsuites[^>]*failures="0"[^>]*errors="0"/);
  });
}

test('a root request runs the owners after a failing one, and its JUnit report holds them all', () => {
  const root = track(mkdtempSync(join(tmpdir(), 'root-junit-')));
  const report = join(root, 'failure.xml');
  const result = Bun.spawnSync(
    [
      'bun',
      fromRoot('scripts/repo-tests.ts'),
      'packages/paths/src/skills.test.ts',
      'packages/plugin-manifest/src/no-matching-file.test.ts',
      'scripts/bun-test-command.test.ts',
      '--reporter=junit',
      `--reporter-outfile=${report}`,
    ],
    { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' }
  );
  expect(result.exitCode).not.toBe(0);
  const xml = readFileSync(report, 'utf8');
  expect(xml).toContain('<testcase name="returns empty paths and missing for undefined input"');
  expect(xml).toContain('no-matching-file.test.ts');
  expect(xml).toContain('<error');
  expect(xml).toContain('sets the default per-test budget');
  const list = result.stdout.toString().split('=== Failing tests ===')[1];
  expect(list).toContain('no-matching-file.test.ts');
});

for (const secondFile of [
  'packages/plugin-manifest/src/index.test.ts',
  'scripts/bun-test-command.test.ts',
]) {
  for (const options of [
    ['-t', '.*'],
    ['--test-name-pattern', '.*'],
    ['--test-name-pattern=.*'],
    ['-t.*'],
  ]) {
    test(`root rejects split name filters before children: ${secondFile}, ${options[0]}`, () => {
      const root = track(mkdtempSync(join(tmpdir(), 'root-name-filter-')));
      const report = join(root, 'rejected.xml');
      const result = Bun.spawnSync(
        [
          'bun',
          fromRoot('scripts/repo-tests.ts'),
          'packages/paths/src/skills.test.ts',
          secondFile,
          ...options,
          '--reporter=junit',
          `--reporter-outfile=${report}`,
        ],
        { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' }
      );
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout.toString()).toBe('');
      const stderr = result.stderr.toString();
      expect(stderr).toContain('Name filters require one test owner');
      expect(stderr).toContain('packages/paths');
      expect(stderr).toContain(
        secondFile.startsWith('packages/') ? 'packages/plugin-manifest' : 'the repository root'
      );
      expect(stderr).not.toContain('bun test v');
      expect(existsSync(report)).toBe(false);
    });
  }
}
