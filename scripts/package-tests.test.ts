/**
 * The package test runner (`package-tests.ts`).
 *
 * Spawned runs prove only the runner's own contract, each once: every isolation group gets
 * its own process, a failing group fails the run, name filters and sharding are refused
 * across groups, JUnit reports combine, and option values stay out of what it prints. How
 * arguments select files and groups is tested in process against the same resolver the
 * runner calls, `resolveRequestedTestGroups`.
 */
import { expect, test } from 'bun:test';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  unlinkSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots, testTimeout } from '@archon/paths/test-utils';
import {
  GROUP_TIMING_LINE,
  POSTGRES_TEST_DIRECTIVE,
  POSTGRES_TEST_URL_ENV,
  SCHEDULED_TEST_DIRECTIVE,
  TEST_ISOLATION_DIRECTIVE,
  WINDOWS_TEST_DIRECTIVE,
} from './package-test-groups';
import {
  junitDestination,
  parseTestArguments,
  resolveRequestedTestGroups,
} from './package-test-requests';
import { bunTestCommand, bunTestEnv } from './bun-test-command';

const track = trackTempRoots();
const runner = join(import.meta.dir, 'package-tests.ts');
function fixture(manifest: object = {}): string {
  const root = track(mkdtempSync(join(tmpdir(), 'package-runner-')));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
  return root;
}
async function native(root: string, args: string[]): Promise<number> {
  const child = Bun.spawn(bunTestCommand(args), {
    cwd: root,
    env: bunTestEnv(),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return code;
}
/** `stderr: 'ignore'` discards Bun's console output, which the groups inherit. */
async function runResult(
  root: string,
  args: string[] = [],
  stderr: 'pipe' | 'ignore' = 'pipe',
  env: Record<string, string> = {}
) {
  const child = Bun.spawn([process.execPath, 'run', runner, ...args], {
    cwd: root,
    stdout: 'pipe',
    stderr,
    env: { ...process.env, ARCHON_TELEMETRY_DISABLED: '1', ARCHON_TEST_PART: '', ...env },
  });
  const [status, stdout, stderrText] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    child.stderr === undefined ? '' : new Response(child.stderr).text(),
  ]);
  return { status, stdout, stderr: stderrText };
}
const LIST_HEADING = '=== Failing tests ===';
function failureLines(text: string): string[] {
  return text.split('\n').filter(line => line.startsWith('✖'));
}
/** The lines of the list that ends a failed run. */
function listedFailures(stdout: string): string[] {
  return failureLines(stdout.split(LIST_HEADING)[1] ?? '');
}
async function run(root: string, args: string[] = []): Promise<number> {
  return (await runResult(root, args)).status;
}
function testFile(root: string, name: string, body: string, isolated = false): void {
  writeFileSync(
    join(root, 'src', `${name}.test.ts`),
    `${isolated ? TEST_ISOLATION_DIRECTIVE : ''}\nimport { test, expect, mock } from 'bun:test';\nimport { appendFileSync } from 'node:fs';\n${body}`
  );
}
/** The files each requested group runs, without the options the runner passes along. */
function requestedFiles(root: string, manifest: object, args: string[]): string[][] {
  return resolveRequestedTestGroups(root, manifest, args).groups.map(group =>
    parseTestArguments(group).positionals.map(token => token.value)
  );
}

for (const concurrency of [1, 2]) {
  test(`each group ends with the line update-test-weights reads, plus its CPU and memory: concurrency=${concurrency}`, async () => {
    const root = fixture({ name: '@archon/fixture', testConcurrency: concurrency });
    testFile(root, 'a', `test('a', () => {});`, true);
    testFile(root, 'b', `test('b', () => {});`, true);
    const { status, stdout } = await runResult(root);
    expect(status).toBe(0);
    const lines = stdout.split('\n').filter(line => line.startsWith('◀'));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toMatch(GROUP_TIMING_LINE);
      expect(line).toMatch(/ \d+\.\ds cpu \d+\.\ds rss [1-9]\d*MB$/);
    }
  });
}

// On Windows the end of Bun's console output, its `(fail)` lines included, can be missing from
// the CI log (#7539). With the console discarded, the runner's own stdout still names what
// failed, from Bun's JUnit report.
test('a failed group names its failing tests on the runner stdout, without Bun console output', async () => {
  const root = fixture({ name: '@archon/fixture' });
  testFile(
    root,
    'fails',
    `import { describe } from 'bun:test';\ndescribe('outer', () => { describe('inner', () => { test('compares <a> & b', () => expect(1).toBe(2)); }); });`,
    true
  );
  testFile(root, 'exits', `test('exits', () => process.exit(1));`, true);
  testFile(
    root,
    'teardown',
    `import { afterAll } from 'bun:test';\ntest('ok', () => {});\nafterAll(() => { throw new Error('teardown-broke'); });`,
    true
  );
  testFile(root, 'passes', `test('passes', () => {});`, true);
  const { status, stdout } = await runResult(
    root,
    ['fails.test', 'exits.test', 'teardown.test', 'passes.test'],
    'ignore'
  );
  expect(status).not.toBe(0);
  const failures = listedFailures(stdout);
  // The same lines follow their group, for a run that a step timeout cuts off before its end.
  expect(failureLines(stdout.split(LIST_HEADING)[0])).toEqual(failures);
  const failureFor = (file: string) => failures.filter(line => line.includes(file));
  expect(failureFor('fails.test.ts')).toHaveLength(1);
  expect(failureFor('fails.test.ts')[0]).toContain('outer > inner > compares <a> & b');
  // process.exit leaves no report, so the line names the group and no test.
  expect(failureFor('exits.test.ts')).toHaveLength(1);
  expect(failureFor('exits.test.ts')[0]).not.toContain(' > exits');
  expect(failureFor('teardown.test.ts')).toHaveLength(1);
  expect(failureFor('teardown.test.ts')[0]).toContain('teardown-broke');
  expect(failureFor('passes.test.ts')).toEqual([]);
});

test(
  'marked module mocks get fresh processes while independent ordinary additions share one',
  async () => {
    const root = fixture();
    writeFileSync(join(root, 'src', 'value.ts'), 'export const value = "real";');
    testFile(
      root,
      'a-mock',
      `mock.module('./value', () => ({ value: 'mock' }));
    const { value } = await import('./value');
    test('mock', () => { expect(value).toBe('mock'); appendFileSync('pids', 'mock:' + process.pid + '\\n'); });`,
      true
    );
    testFile(
      root,
      'b-real',
      `import { value } from './value';
    test('real', () => { expect(value).toBe('real'); appendFileSync('pids', 'real:' + process.pid + '\\n'); });`,
      true
    );
    const manifest = readFileSync(join(root, 'package.json'), 'utf8');
    for (const name of ['one', 'two']) {
      testFile(
        root,
        name,
        `test('${name}', () => appendFileSync('pids', '${name}:' + process.pid + '\\n'));`
      );
    }
    expect(await run(root)).toBe(0);
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(manifest);
    const pids = new Map(
      readFileSync(join(root, 'pids'), 'utf8')
        .trim()
        .split('\n')
        .map(line => {
          const [name, pid] = line.split(':');
          return [name, pid] as const;
        })
    );
    expect([...pids.keys()].sort()).toEqual(['mock', 'one', 'real', 'two']);
    expect(pids.get('one')).toBe(pids.get('two'));
    expect(new Set([pids.get('mock'), pids.get('real'), pids.get('one')]).size).toBe(3);
  },
  testTimeout(5000)
);

for (const testConcurrency of [1, 2]) {
  for (const args of [[], ['src/']]) {
    test(
      `groups after a failed one still run: concurrency=${testConcurrency}, arguments=[${args.join()}]`,
      async () => {
        const root = fixture({ testConcurrency });
        // Two failures: with two groups at once, the last group starts only after one of them.
        for (const name of ['a', 'b']) {
          testFile(root, name, `test('fails', () => { throw new Error('expected'); });`, true);
        }
        testFile(root, 'z', `test('later', () => appendFileSync('later', 'ran'));`, true);
        const { status, stdout } = await runResult(root, args);
        expect(status).toBe(1);
        expect(readFileSync(join(root, 'later'), 'utf8')).toBe('ran');
        const failures = listedFailures(stdout);
        expect(failures).toHaveLength(2);
        // No directory: Bun's report writes the path with backslashes on Windows.
        expect(failures.join()).toContain('a.test.ts > fails');
        expect(failures.join()).toContain('b.test.ts > fails');
      },
      testTimeout(5000)
    );
  }
}

test(
  'testConcurrency runs that many groups at once, each in its own process',
  async () => {
    const root = fixture({ testConcurrency: 2 });
    // Each group waits for the file the other writes, so both pass only side by side.
    const rendezvous = (mine: string, theirs: string): string =>
      `import { existsSync, writeFileSync } from 'node:fs';
    test('meets', async () => {
      writeFileSync('${mine}', String(process.pid));
      const deadline = Date.now() + 4000;
      while (!existsSync('${theirs}') && Date.now() < deadline) await Bun.sleep(25);
      expect(existsSync('${theirs}')).toBe(true);
    }, 5000);`;
    testFile(root, 'a', rendezvous('a-ready', 'b-ready'), true);
    testFile(root, 'b', rendezvous('b-ready', 'a-ready'), true);
    expect(await run(root)).toBe(0);
    expect(readFileSync(join(root, 'a-ready'), 'utf8')).not.toBe(
      readFileSync(join(root, 'b-ready'), 'utf8')
    );
  },
  testTimeout(10000)
);

test(
  'name filters and sharding across groups fail before loading any test',
  async () => {
    const root = fixture();
    for (const name of ['a', 'b']) {
      testFile(root, name, `appendFileSync('loaded', 'yes'); test('wanted', () => {});`, true);
    }
    const report = join(root, 'rejected.xml');
    for (const [args, refusal] of [
      [
        ['src/', '-t', 'wanted', '--reporter=junit', '--reporter-outfile', report],
        'Name filters require',
      ],
      [['src/', '--shard=2/2'], 'Sharding requires'],
    ] as const) {
      const result = await runResult(root, [...args]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`${refusal} one isolation group`);
      for (const name of ['a', 'b']) expect(result.stderr).toContain(`./src/${name}.test.ts`);
      expect(existsSync(join(root, 'loaded'))).toBe(false);
      expect(existsSync(report)).toBe(false);
    }
    expect(await run(root, ['a.test', '--shard=1/1'])).toBe(0);
    expect(readFileSync(join(root, 'loaded'), 'utf8')).toBe('yes');
  },
  testTimeout(5000)
);

test('every spelling of a name filter or shard is seen, whichever groups it spans', () => {
  const root = fixture({ testGroups: [['src/a.test.ts'], ['src/b.test.ts']] });
  for (const name of ['a', 'b']) testFile(root, name, `test('wanted', () => {});`, true);
  const manifest = { testGroups: [['src/a.test.ts'], ['src/b.test.ts']] };
  for (const args of [
    ['a.test', 'b.test', '-t', 'wanted'],
    ['src/', '--test-name-pattern', 'wanted'],
    ['src/', '--test-name-pattern=wanted'],
    ['src/', '-twanted'],
  ]) {
    const request = resolveRequestedTestGroups(root, manifest, args);
    expect(request.groups).toHaveLength(2);
    expect(request.namePattern).toBe('wanted');
  }
  // An empty pattern is still a filter.
  expect(resolveRequestedTestGroups(root, manifest, ['-t', '']).namePattern).toBe('');
  for (const args of [['src/', '--shard=2/2'], ['src/', '--shard', '2/2'], ['--shard=2/2']]) {
    const request = resolveRequestedTestGroups(root, manifest, args);
    expect(request.groups).toHaveLength(2);
    expect(request.hasShard).toBe(true);
  }
});

test('requested selectors keep isolation and shared groups, and pass their options on', () => {
  // The runner resolves selectors from its real working directory.
  const root = realpathSync(fixture());
  for (const name of ['a', 'b']) testFile(root, name, `test('${name}', () => {});`, true);
  testFile(root, 'shared-one', `test('one', () => {});`);
  testFile(root, 'shared-two', `test('two', () => {});`);
  // Every spelling of a path names the one file, in its own group.
  for (const alias of [
    'src/b.test.ts',
    'src/../src/b.test.ts',
    './src//b.test.ts',
    join(realpathSync(root), 'src/b.test.ts'),
  ]) {
    expect(requestedFiles(root, {}, ['src/a.test.ts', alias])).toEqual([
      ['./src/a.test.ts'],
      ['./src/b.test.ts'],
    ]);
  }
  // A directory and an overlapping selector keep the shared files in one group, once.
  const options = ['--test-name-pattern', 'two', '--timeout', '1000', '--bail', '2'];
  const request = resolveRequestedTestGroups(root, { testGroups: [['src/']] }, [
    'src/',
    'shared-one',
    ...options,
  ]);
  expect(request.groups).toEqual([
    [
      ...options,
      './src/a.test.ts',
      './src/b.test.ts',
      './src/shared-one.test.ts',
      './src/shared-two.test.ts',
    ],
  ]);
  // A substring selects only the files whose path contains it.
  expect(requestedFiles(root, {}, ['shared-one'])).toEqual([['./src/shared-one.test.ts']]);
});

test('optional flags leave the following file selector intact', () => {
  const root = fixture();
  testFile(root, 'one', `test('one', () => {});`, true);
  testFile(root, 'two', `test('two', () => {});`, true);
  for (const option of ['--changed', '--changed=HEAD', '--parallel=2', '--bail=1']) {
    expect(resolveRequestedTestGroups(root, {}, [option, 'one']).groups).toEqual([
      [option, './src/one.test.ts'],
    ]);
  }
  expect(resolveRequestedTestGroups(root, {}, ['one', '-t', 'two']).groups).toEqual([
    ['-t', 'two', './src/one.test.ts'],
  ]);
});

test('a test that testGroups does not name still gets a group', () => {
  const declaration = { testGroups: [['src/covered.test.ts']] };
  const root = fixture(declaration);
  testFile(root, 'covered', `test('covered', () => {});`);
  testFile(root, 'unlisted', `test('unlisted', () => {});`);
  expect(resolveRequestedTestGroups(root, declaration, ['src/']).groups).toEqual([
    ['./src/covered.test.ts'],
    ['./src/unlisted.test.ts'],
  ]);
});

test('test subprocesses keep the caller Bun options', () => {
  expect(bunTestEnv({ BUN_OPTIONS: '--smol' }).BUN_OPTIONS).toBe('--smol');
});

test(
  'requested JUnit combines every group',
  async () => {
    const root = fixture({ testConcurrency: 2 });
    testFile(root, 'a', `test('first', () => { throw new Error('expected'); });`, true);
    testFile(root, 'b', `test('second', () => {});`, true);
    testFile(root, 'c', `test('third', () => appendFileSync('third', 'ran'));`, true);
    const report = join(root, 'report.xml');
    expect(await run(root, ['src/', '--reporter=junit', '--reporter-outfile', report])).not.toBe(0);
    const xml = readFileSync(report, 'utf8');
    for (const name of ['first', 'second', 'third']) expect(xml).toContain(`name="${name}"`);
    expect(xml).toMatch(/<testsuites[^>]*tests="4"/);
    expect(xml).toMatch(/<testsuites[^>]*failures="1"/);
    expect(readFileSync(join(root, 'third'), 'utf8')).toBe('ran');
  },
  testTimeout(5000)
);

test('directive failures stop before executing groups or writing reports', async () => {
  const root = fixture();
  testFile(root, 'unmarked', `mock.module('./value', () => ({}));`);
  testFile(root, 'valid', `appendFileSync('loaded', 'yes'); test('valid', () => {});`, true);
  const report = join(root, 'discovery.xml');
  const result = await runResult(root, ['src/', '--reporter=junit', '--reporter-outfile', report]);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('unmarked.test.ts');
  expect(existsSync(join(root, 'loaded'))).toBe(false);
  expect(existsSync(report)).toBe(false);
});

// A selector is a substring, so `a.test.ts` selects `a.test.tsx` too. Bun would then run
// `a.test.tsx` twice, once for each bare path; the runner passes `./` paths, so each
// selected file runs once.
test('colliding test filenames execute once each', async () => {
  const root = fixture();
  for (const extension of ['ts', 'tsx']) {
    writeFileSync(
      join(root, 'src', `a.test.${extension}`),
      `${TEST_ISOLATION_DIRECTIVE}\nimport { test } from 'bun:test';
      import { appendFileSync } from 'node:fs';
      test('${extension}', () => appendFileSync('ran', '${extension}\\n'));`
    );
  }
  expect(await run(root, ['src/a.test.ts'])).toBe(0);
  expect(readFileSync(join(root, 'ran'), 'utf8').trim().split('\n').sort()).toEqual(['ts', 'tsx']);
  unlinkSync(join(root, 'ran'));
  expect(await run(root, ['src/a.test.tsx'])).toBe(0);
  expect(readFileSync(join(root, 'ran'), 'utf8').trim().split('\n')).toEqual(['tsx']);
});

test(
  '--windows runs exactly the marked files, not unmarked files whose path ends the same way',
  async () => {
    const root = fixture();
    const probe = `import { test } from 'bun:test';\nimport { appendFileSync } from 'node:fs';\ntest('ran', () => appendFileSync('ran', import.meta.path + '\\n'));\n`;
    mkdirSync(join(root, 'src/db'), { recursive: true });
    mkdirSync(join(root, 'src/fixtures/src/db'), { recursive: true });
    writeFileSync(join(root, 'src/db/probe.test.ts'), `${WINDOWS_TEST_DIRECTIVE}\n${probe}`);
    writeFileSync(join(root, 'src/fixtures/src/db/probe.test.ts'), probe);

    expect(await run(root, ['--windows'])).toBe(0);
    expect(
      readFileSync(join(root, 'ran'), 'utf8')
        .trim()
        .split('\n')
        .map(path => path.replaceAll('\\', '/'))
    ).toEqual([realpathSync(join(root, 'src/db/probe.test.ts')).replaceAll('\\', '/')]);
  },
  testTimeout(20_000)
);

test(
  'a normal run skips scheduled-only files and says so; --scheduled and a named file run them',
  async () => {
    const root = fixture();
    const probe = (name: string) =>
      `import { test } from 'bun:test';\nimport { appendFileSync } from 'node:fs';\ntest('ran', () => appendFileSync('ran', '${name}\\n'));\n`;
    writeFileSync(join(root, 'src/fast.test.ts'), probe('fast'));
    writeFileSync(join(root, 'src/slow.test.ts'), `${SCHEDULED_TEST_DIRECTIVE}\n${probe('slow')}`);
    const ran = (): string[] => {
      const lines = readFileSync(join(root, 'ran'), 'utf8').trim().split('\n');
      unlinkSync(join(root, 'ran'));
      return lines;
    };

    const normal = await runResult(root);
    expect(normal.status).toBe(0);
    expect(normal.stdout).toContain('skipped 1 scheduled-only test file (');
    expect(ran()).toEqual(['fast']);
    expect(await run(root, ['--scheduled'])).toBe(0);
    expect(ran()).toEqual(['slow']);
    expect(await run(root, ['src/slow.test.ts'])).toBe(0);
    expect(ran()).toEqual(['slow']);
  },
  testTimeout(20_000)
);

test(
  '--postgres refuses to run without a server; a normal run still includes the marked file',
  async () => {
    const root = fixture();
    writeFileSync(
      join(root, 'src/marked.test.ts'),
      `${POSTGRES_TEST_DIRECTIVE}\nimport { test } from 'bun:test';\nimport { writeFileSync } from 'node:fs';\ntest('ran', () => writeFileSync('ran', ''));\n`
    );
    const noServer = { [POSTGRES_TEST_URL_ENV]: '' };

    const refused = await runResult(root, ['--postgres'], 'pipe', noServer);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(POSTGRES_TEST_URL_ENV);
    expect(existsSync(join(root, 'ran'))).toBe(false);

    expect((await runResult(root, [], 'pipe', noServer)).status).toBe(0);
    expect(existsSync(join(root, 'ran'))).toBe(true);
  },
  testTimeout(20_000)
);

test.each([
  ['scheduled', SCHEDULED_TEST_DIRECTIVE],
  ['postgres', POSTGRES_TEST_DIRECTIVE],
])(
  'the %s set runs one group at a time, whatever testConcurrency says',
  async (set, directive) => {
    const root = fixture({ testConcurrency: 2 });
    // A second group that starts while the first runs finds its directory and fails.
    const alone = `// @archon-test-isolated
${directive}
import { test } from 'bun:test';
import { mkdirSync, rmdirSync } from 'node:fs';
test('alone', async () => { mkdirSync('running'); await Bun.sleep(1000); rmdirSync('running'); });
`;
    for (const name of ['a', 'b']) writeFileSync(join(root, `src/${name}.test.ts`), alone);
    const env = { [POSTGRES_TEST_URL_ENV]: 'postgres://unused' };
    expect((await runResult(root, [`--${set}`], 'pipe', env)).status).toBe(0);
  },
  testTimeout(20_000)
);

// A requested name filter must leave Bun's own exit status alone. One case per shape Bun
// treats unusually: a skipped test that matches, a skipped suite whose filter matches
// nothing (Bun exits 0 there, where an unmatched test exits 1), and the double space Bun
// puts in a test name under an empty describe.
test(
  'name filters keep the native outcome for skipped tests, skipped suites and empty names',
  async () => {
    const body = `() => { throw new Error('must remain skipped'); }`;
    for (const [source, cases] of [
      [`test.skip('wanted & "quoted"', ${body});`, [['^wanted & "quoted"$', 0]]],
      [
        `import { describe } from 'bun:test';
         describe.skip('outer', () => { describe('inner', () => { test('wanted', ${body}); }); });`,
        [['absent', 0]],
      ],
      [
        `import { describe } from 'bun:test';
         describe('outer', () => describe('', () => { test('wanted', () => appendFileSync('executed', 'yes')); }));`,
        [
          ['^outer  wanted$', 0],
          ['^outer wanted$', 1],
        ],
      ],
      [`test('', () => {});`, [['^$', 1]]],
    ] as const) {
      const root = fixture();
      testFile(root, 'names', source, true);
      for (const [pattern, expected] of cases) {
        const args = ['src/', '-t', pattern];
        const code = await native(root, args);
        expect(code).toBe(expected);
        expect(await run(root, args)).toBe(code);
      }
    }
  },
  testTimeout(10000)
);

test(
  'a single-group name filter stays green only when a matching test passes',
  async () => {
    const root = fixture({ testConcurrency: 2 });
    testFile(root, 'a', `test('other', () => { throw new Error('filtered'); });`);
    testFile(root, 'b', `test('wanted', () => appendFileSync('ran', 'yes'));`);
    expect(await run(root, ['src/', '-t', 'wanted'])).toBe(0);
    expect(readFileSync(join(root, 'ran'), 'utf8')).toBe('yes');
    testFile(root, 'b', `test('wanted', () => { throw new Error('real failure'); });`);
    expect(await run(root, ['src/', '-t', 'wanted'])).not.toBe(0);
    // A file that fails to load is a failure, not a file with nothing to match.
    testFile(root, 'b', `test('other', () => {}); throw new Error('load failure');`);
    expect(await run(root, ['src/', '-t', 'wanted'])).not.toBe(0);
  },
  testTimeout(5000)
);

test('JUnit destination follows the final reporter and outfile options', () => {
  for (const [args, expected] of [
    [[], undefined],
    [['--reporter=junit'], undefined],
    [['--reporter-outfile=ignored.xml'], undefined],
    [
      ['--reporter=junit', '--reporter-outfile=first.xml', '--reporter-outfile', 'last.xml'],
      'last.xml',
    ],
    [['--reporter=junit', '--reporter-outfile=result.xml', '--reporter=dots'], undefined],
    [['--reporter=dots', '--reporter=junit', '--reporter-outfile=result.xml'], 'result.xml'],
  ] satisfies [string[], string | undefined][]) {
    expect(junitDestination(parseTestArguments(args).optionTokens)).toBe(expected);
  }
});

// The runner prints the groups it refuses and each group it starts and finishes; none of
// that may carry an option's value, which can be a secret (`--define API_KEY=...`).
test('requested diagnostics exclude option values', async () => {
  const root = fixture({ testConcurrency: 2 });
  testFile(root, 'a', `test('wanted', () => {});`, true);
  testFile(root, 'b', `test('wanted', () => {});`, true);
  const secret = 'probe-secret';
  for (const options of [[`--define=API_KEY="${secret}"`], ['--define', `API_KEY="${secret}"`]]) {
    for (const selection of [['a.test'], ['src/', '-t', 'wanted']]) {
      const result = await runResult(root, [...options, ...selection]);
      expect(result.status).toBe(selection.length === 1 ? 0 : 1);
      expect(result.stdout + result.stderr).not.toContain(secret);
      expect(result.stdout + result.stderr).not.toContain('--define');
      expect(result.stdout + result.stderr).toContain('./src/a.test.ts');
    }
  }
});
