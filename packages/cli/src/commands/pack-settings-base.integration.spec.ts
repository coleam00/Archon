// @archon-test-isolated
/**
 * Where a run takes its pack settings from: the project's base branch, not the change it
 * works on nor the operator's stale checkout. Real git and SQLite; every command and every
 * start it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { packGraphSchema } from '@archon/workflows/pack-graph';
import {
  type Fixture,
  makeFixture,
  metadata,
  type RunRow,
  settledRuns,
  startBuild,
} from '../test-support/checkout-handoff-fixture';
import { captureWorkflowCommand } from '../test-support/command';
import { route } from '../test-support/cli-route';

const track = trackTempRoots();
const SETTINGS = '.archon/packs/chain.yaml';

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function git(cwd: string, ...args: string[]): string {
  const done = Bun.spawnSync(['git', '-C', cwd, ...args]);
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  return done.stdout.toString().trim();
}

const RULES = `name: rules
description: Record the greeting and the policy this run is held to.
nodes:
  - id: record
    bash: |
      printf '%s' "$INPUTS_GREETING" > "$ROOT/greeting"
      [ -z "$INPUTS_POLICY" ] || cat "$INPUTS_POLICY" > "$ROOT/policy"
`;

/** A project with a `chain` pack whose `rules` stage records its settings; no settings file. */
async function project(label: string, pack = ''): Promise<Fixture> {
  const fixture = await makeFixture(track, label, 'true');
  write(
    fixture.repo,
    '.archon/workflows/chain/.pack/pack.yaml',
    `inputs:\n  greeting: { default: unset }\n  policy: { default: '', file: true }\n${pack}`
  );
  write(
    fixture.repo,
    '.archon/workflows/chain/rules/rules.yaml',
    RULES.replaceAll('$ROOT', fixture.root)
  );
  fixture.git('add', '.');
  fixture.git('commit', '-qm', 'pack');
  fixture.git('push', '-q', 'origin', 'main');
  return fixture;
}

/** Land `files` on the base from another clone: the operator's checkout never pulls them. */
function land(fixture: Fixture, files: Record<string, string>): string {
  const upstream = join(fixture.root, 'upstream');
  if (!existsSync(upstream)) {
    git(fixture.root, 'clone', '-q', join(fixture.root, 'origin.git'), upstream);
    git(upstream, 'config', 'user.name', 'Test');
    git(upstream, 'config', 'user.email', 'test@example.com');
  }
  for (const [path, text] of Object.entries(files)) write(upstream, path, text);
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-qm', 'land');
  git(upstream, 'push', '-q', 'origin', 'main');
  return git(upstream, 'rev-parse', 'HEAD');
}

/** Bind `rules` to the build's checkout, reading its workflows from `source` when one is named. */
function bindRules(fixture: Fixture, source: string | undefined): void {
  fixture.bind('rules-after-build', 'build', 'built', 'rules');
  if (source === undefined) return;
  const path = join(fixture.home, 'triggers', 'rules-after-build.json');
  const file = JSON.parse(readFileSync(path, 'utf8'));
  file.binding.launch.discoveryCwd = source;
  writeFileSync(path, JSON.stringify(file));
}

const settingsRecord = (run: RunRow | undefined) =>
  (metadata(run).workflow_source as { pack_settings?: unknown } | undefined)?.pack_settings;

describe('a stage on an open change', () => {
  for (const [definitions, explicit] of [
    ['from the base branch', false],
    ['from an explicit source', true],
  ] as const) {
    for (const [change, edits] of [
      ['lacks the settings file', ''],
      [
        'edits the settings file',
        `mkdir -p .archon/packs && printf 'settings:\\n  greeting: from-change\\n' > ${SETTINGS}`,
      ],
    ] as const) {
      test(`uses the base's settings when the change ${change}, with workflows ${definitions}`, async () => {
        const fixture = await project('settings');
        // The build opens the change, and settings land on the base before the stage starts.
        write(
          fixture.repo,
          '.archon/workflows/build.yaml',
          readFileSync(join(fixture.repo, '.archon/workflows/build.yaml'), 'utf8').replace(
            'set -e\n',
            `set -e\n      ${edits || ':'}\n      (${[
              `git clone -q '${fixture.root}/origin.git' '${fixture.root}/landing'`,
              `cd '${fixture.root}/landing'`,
              'mkdir -p .archon/packs',
              `printf 'settings:\\n  greeting: from-base\\n' > ${SETTINGS}`,
              'git add .',
              'git -c user.name=t -c user.email=t@t commit -qm land',
              'git push -q origin HEAD:main',
            ].join(' && ')})\n`
          )
        );
        fixture.git('commit', '-qam', 'build lands settings');
        fixture.git('push', '-q', 'origin', 'main');
        bindRules(fixture, explicit ? fixture.repo : undefined);

        await startBuild(fixture);
        const [build, rules] = await settledRuns(fixture, 2);

        expect(rules).toMatchObject({ workflow_name: 'rules', status: 'completed' });
        // The stage worked on the change's own checkout, which holds the change's side.
        expect(rules?.working_path).toBe(build?.working_path ?? '');
        const inChange = join(rules?.working_path ?? '', SETTINGS);
        expect(existsSync(inChange)).toBe(edits !== '');
        expect(readFileSync(join(fixture.root, 'greeting'), 'utf8')).toBe('from-base');
        expect(metadata(rules).inputs).toMatchObject({ greeting: 'from-base' });
        expect(settingsRecord(rules)).toEqual({
          remote: 'origin',
          branch: 'main',
          commit: git(join(fixture.root, 'landing'), 'rev-parse', 'HEAD'),
          checkout: fixture.repo,
          local_files: [],
        });
        expect(existsSync(join(fixture.repo, SETTINGS))).toBe(false);
      });
    }
  }

  test('is refused, naming the side, when the base names a file its checkout lacks', async () => {
    const fixture = await project('lacks-file');
    bindRules(fixture, undefined);
    const started = await fixture.run('build', '--item', 'issue-1');
    expect(started.exitCode).toBe(0);
    // The build's start is prepared; its worktree is cut from the base as it was then.
    const commit = land(fixture, {
      [SETTINGS]: 'settings:\n  policy: docs/policy.md\n',
      'docs/policy.md': 'be kind\n',
    });

    const [build, rules] = await settledRuns(fixture, 2);

    expect(rules).toMatchObject({ workflow_name: 'rules', status: 'failed' });
    const error = String(metadata(rules).error);
    expect(error).toContain(`${SETTINGS} (on origin/main at ${commit.slice(0, 12)})`);
    // The refused run records no checkout of its own; the build's is the one it was given.
    // The value keeps the slashes it was written with, on Windows too.
    expect(build?.working_path).toBeTruthy();
    expect(error).toContain(`(${build?.working_path}${sep}docs/policy.md)`);
    expect(error).not.toContain('workflow-source');
  });
});

describe('a start from a checkout that has not pulled the base', () => {
  test('runs with a setting and the file it names that landed together', async () => {
    const fixture = await project('landed-file');
    land(fixture, {
      [SETTINGS]: 'settings:\n  policy: docs/policy.md\n',
      'docs/policy.md': 'be kind\n',
    });

    const started = await fixture.run('rules', '--item', 'issue-1');

    expect(started.exitCode).toBe(0);
    expect(await settledRuns(fixture, 1)).toMatchObject([{ status: 'completed' }]);
    expect(readFileSync(join(fixture.root, 'policy'), 'utf8')).toBe('be kind\n');
  });

  test('is refused before launch when the named file is on neither side', async () => {
    const fixture = await project('no-file');
    const commit = land(fixture, { [SETTINGS]: 'settings:\n  policy: docs/none.md\n' });

    const started = await fixture.run('rules', '--item', 'issue-1', '--json');

    expect(started.exitCode).not.toBe(0);
    const { refusal } = JSON.parse(started.stdout) as {
      refusal: { message: string; refusal: { fileSetting: unknown } };
    };
    const side = `${SETTINGS} (on origin/main at ${commit.slice(0, 12)})`;
    expect(refusal.refusal.fileSetting).toMatchObject({ setting: 'policy', settingsFile: side });
    // The checkout's own copy sets no policy, so the refusal says where the value is.
    expect(refusal.message).toContain(`(value from ${side}); on the base branch, add`);
    expect(await settledRuns(fixture, 0)).toEqual([]);
  });

  test("has its forge judged by the base's settings, the ones its run reads", async () => {
    const fixture = await project(
      'forge',
      '  repo_host: {}\n  repo_path: {}\nforge:\n  operations: [pr.view]\n  repository: { host: repo_host, path: repo_path }\n'
    );
    // Half a repository is refused before any forge is asked, so the refusal says what was read.
    land(fixture, { [SETTINGS]: 'settings:\n  repo_host: github.com\n' });

    const started = await fixture.run('rules', '--item', 'issue-1');

    expect(started.stderr + started.stdout).toContain(
      "the run sets input 'repo_host' but not 'repo_path'"
    );
  });

  test('is told by pack graph and validate which values it would use, and why not when the base cannot be read', async () => {
    const fixture = await project('reads');
    write(fixture.repo, SETTINGS, 'settings:\n  greeting: old\n');
    fixture.git('add', '.');
    fixture.git('commit', '-qm', 'settings');
    fixture.git('push', '-q', 'origin', 'main');
    const graph = async () => {
      const read = await fixture.cli(route.pack, ['pack', 'graph', 'chain', '--json']);
      const { settings, settingsFile } = packGraphSchema.parse(JSON.parse(read.stdout));
      return { greeting: settings.find(({ name }) => name === 'greeting')?.value, settingsFile };
    };
    const validate = async () => {
      const read = await fixture.cli(route.validate, ['validate', 'workflows', 'rules', '--json']);
      const { results } = JSON.parse(read.stdout) as {
        results: { workflowName: string; issues: { level: string; message: string }[] }[];
      };
      const issues = results
        .filter(result => result.workflowName.startsWith('.archon/packs'))
        .flatMap(result => result.issues.map(({ level, message }) => ({ level, message })));
      return { exitCode: read.exitCode, issues };
    };
    expect((await validate()).issues).toEqual([]);

    const commit = land(fixture, { [SETTINGS]: 'settings:\n  greeting: landed\n' });
    const side = `on origin/main at ${commit.slice(0, 12)}`;
    expect(await graph()).toEqual({
      greeting: 'landed',
      settingsFile: { path: SETTINGS, read: true, problems: [] },
    });
    expect(await validate()).toEqual({
      exitCode: 0,
      issues: [
        { level: 'warning', message: expect.stringContaining(`${side}, which sets 'greeting'`) },
      ],
    });

    // Broken only on the base: the branch that repairs it still passes.
    land(fixture, { [SETTINGS]: 'settings:\n  colour: red\n' });
    expect((await graph()).settingsFile.problems).toEqual([
      expect.stringContaining("unknown setting 'colour'"),
    ]);
    expect(await validate()).toEqual({
      exitCode: 0,
      issues: [{ level: 'warning', message: expect.stringContaining("unknown setting 'colour'") }],
    });

    fixture.git('remote', 'set-url', 'origin', join(fixture.root, 'gone.git'));
    const unread = await graph();
    expect(unread).toMatchObject({ greeting: null, settingsFile: { read: false } });
    expect(unread.settingsFile.problems).toEqual([expect.stringContaining('Cannot read')]);
    expect(await validate()).toEqual({
      exitCode: 0,
      issues: [{ level: 'warning', message: expect.stringContaining('cannot be read') }],
    });
  });
});

test('a folder project without git reads its own settings file, and records no base', async () => {
  const fixture = await project('folder');
  const folder = join(fixture.root, 'folder');
  write(folder, '.archon/workflows/chain/.pack/pack.yaml', 'inputs:\n  greeting: {}\n');
  write(
    folder,
    '.archon/workflows/chain/rules/rules.yaml',
    RULES.replaceAll('$ROOT', fixture.root)
  );
  write(folder, SETTINGS, 'settings:\n  greeting: from-folder\n');
  const registered = await captureWorkflowCommand(fixture.home, async host => {
    const { registerFolder } = await import('@archon/core/handlers/clone');
    await registerFolder(host.records.codebases, folder, 'plain');
  });
  expect(registered.status).toBe(0);

  const started = await fixture.cli(route.run, [
    ...['workflow', 'run', '--workflow', 'rules', '--project', 'plain', '--no-follow'],
  ]);

  expect(started.exitCode).toBe(0);
  const [run] = await settledRuns(fixture, 1);
  expect(run).toMatchObject({ status: 'completed' });
  expect(readFileSync(join(fixture.root, 'greeting'), 'utf8')).toBe('from-folder');
  expect(settingsRecord(run)).toBeUndefined();
});
