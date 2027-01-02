// @archon-test-isolated
/**
 * A `result_of` input resolves in an installed pack, from a value supplied by hand, or from
 * a project's pack settings; with no item and no value it is refused.
 * Real SQLite, every command and every start in this process through its CLI route.
 */
import { expect, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import * as forgeAccess from '@archon/workflows/run-forge-access';
import {
  readRunDispatchMetadata,
  readSubrunMetadata,
} from '@archon/workflows/schemas/run-metadata';
import { installPack } from '../test-support/installed-pack';
import {
  AGAIN,
  detail,
  type Fixture,
  itemRuns,
  makeFixture,
  historyReader,
  reader,
  run,
  STAGE_A,
  STAGE_B,
} from '../test-support/item-results-fixture';

const track = trackTempRoots();

test("an installed pack's bare result_of reads that pack's own workflow (#6357)", async () => {
  // The project has its own `stage-a`, which the pack's bare `stage-a` must not read.
  const fixture = await makeFixture(track, 'installed', { 'stage-a': STAGE_A });
  installPack(fixture.home, {
    'stage-a': STAGE_A,
    'stage-c': reader('stage-c', 'stage-a'),
    'reads-project': reader('reads-project', 'stage-b'),
    again: AGAIN,
    history: historyReader('history', 'stage-a'),
  });
  writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'stage-b.yaml'), STAGE_B);
  await fixture.start(run('acme/stages:stage-a', 'tag=pack'));
  await fixture.start(run('stage-a', 'tag=project'));
  await fixture.start(run('stage-b'));
  const [packA, , projectB] = await itemRuns(fixture);

  const output = await fixture.start(run('acme/stages:stage-c'));
  expect(output).toContain(`result of \`acme/stages:stage-a\` run \`${String(packA?.id)}\``);
  // A name the pack does not hold reads the project's workflow, as before.
  const outside = await fixture.start(run('acme/stages:reads-project'));
  expect(outside).toContain(`result of \`stage-b\` run \`${String(projectB?.id)}\``);
  await fixture.start(run('acme/stages:again'));
  await fixture.start(run('acme/stages:again'));

  const runs = await itemRuns(fixture);
  const value = async (index: number): Promise<unknown> =>
    (await detail(fixture, runs[index]?.id)).result.value;
  expect(await value(3)).toEqual({ read: { tag: 'pack', pad: '' } });
  expect(await value(4)).toEqual({ read: { done: true } });
  expect(await value(5)).toEqual({ round: 1 });
  expect(await value(6)).toEqual({ round: 2 });
  // A bare history_of reads the pack's own runs too, not the project's `stage-a`.
  await fixture.start(run('acme/stages:history'));
  const historyRun = (await itemRuns(fixture)).at(-1);
  const history = (await detail(fixture, historyRun?.id)).result.value as {
    rounds: { run_id: string }[];
  };
  expect(history.rounds.map(round => round.run_id)).toEqual([String(packA?.id)]);
});

test('a reader with no item is refused before it starts, unless the value is supplied', async () => {
  const fixture = await makeFixture(track, 'no-item');
  const refused = await fixture.attemptStart([
    ...['workflow', 'run', '--workflow', 'stage-c', '--no-worktree'],
  ]);
  expect(refused.exitCode).not.toBe(0);
  expect(`${refused.stdout}${refused.stderr}`).toContain(
    "reads input 'prior' from result_of 'stage-a', which resolves from the run's item"
  );
  // Refused in preparation, so no run exists to read as cancelled.
  expect(fixture.rows()).toEqual([]);

  await fixture.start([
    ...['workflow', 'run', '--workflow', 'stage-c', '--no-worktree'],
    ...['--input', 'prior="supplied"'],
  ]);
  const supplied = fixture.rows()[0];
  expect(supplied?.status).toBe('completed');
  expect((await detail(fixture, supplied?.id)).result.value).toEqual({
    read: 'supplied',
  });
});

test('a reader with no item starts when its project pack settings supply the value', async () => {
  const fixture = await makeFixture(track, 'pack-setting', {});
  const pack = join(fixture.projectRoot, '.archon', 'workflows', 'kit');
  mkdirSync(join(pack, 'kit-reader'), { recursive: true });
  writeFileSync(join(pack, 'kit-reader', 'kit-reader.yaml'), reader('kit-reader', 'stage-a'));
  mkdirSync(join(pack, '.pack'), { recursive: true });
  writeFileSync(join(pack, '.pack', 'pack.yaml'), 'inputs:\n  prior: { type: string }\n');
  mkdirSync(join(fixture.projectRoot, '.archon', 'packs'), { recursive: true });
  writeFileSync(
    join(fixture.projectRoot, '.archon', 'packs', 'kit.yaml'),
    `settings:\n  prior: '"from-project"'\n`
  );
  await fixture.start(['workflow', 'run', '--workflow', 'kit-reader', '--no-worktree']);
  const [started] = fixture.rows();
  expect((await detail(fixture, started?.id)).result.value).toEqual({
    read: 'from-project',
  });
});

const metadataOf = (fixture: Fixture) =>
  fixture.rows().map(row => JSON.parse(row.metadata) as Record<string, unknown>);

/** Declare pack `kit`; the returned function writes its project settings and its `kit-build`. */
function kitPack(
  fixture: Fixture,
  declaration: string
): (settings: string, ...defaulted: string[]) => void {
  const pack = join(fixture.projectRoot, '.archon', 'workflows', 'kit');
  const settingsDir = join(fixture.projectRoot, '.archon', 'packs');
  for (const dir of [join(pack, 'kit-build'), join(pack, '.pack'), settingsDir])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(pack, '.pack', 'pack.yaml'), declaration);
  return (settings, ...defaulted) => {
    writeFileSync(join(settingsDir, 'kit.yaml'), `settings:\n${settings}`);
    writeFileSync(
      join(pack, 'kit-build', 'kit-build.yaml'),
      STAGE_B.replace('stage-b', 'kit-build').replace(
        'returns:',
        ['inputs:', '  issue: { required: true }', ...defaulted, 'returns:'].join('\n')
      )
    );
  };
}

test('each run of a superseding chain keeps what the first was given, and no setting or default', async () => {
  const fixture = await makeFixture(track, 'supersede-chain', {});
  const setUp = kitPack(fixture, 'inputs:\n  strict: { type: bool }\n');
  setUp('  strict: false\n', '  target: { default: staging }');
  await fixture.start(run('kit-build', 'issue=7'));
  for (const strict of ['true', 'false']) {
    setUp(`  strict: ${strict}\n`);
    await fixture.start([...run('kit-build'), '--supersedes', String(fixture.rows().at(-1)?.id)]);
  }
  expect(metadataOf(fixture).map(row => readSubrunMetadata(row).inputs)).toEqual([
    { issue: '7', strict: 'false', target: 'staging' },
    { issue: '7', strict: 'true' },
    { issue: '7', strict: 'false' },
  ]);
  expect(metadataOf(fixture).map(row => readRunDispatchMetadata(row)?.supplied_inputs)).toEqual(
    Array(3).fill(['issue'])
  );
});

test('a superseding run acts on the forge repository the settings name now, or the one it was given', async () => {
  const fixture = await makeFixture(track, 'supersede-forge', {});
  const setUp = kitPack(
    fixture,
    'inputs:\n  host: {}\n  path: {}\nforge:\n  operations: [pr.create]\n  repository: { host: host, path: path }\n'
  );
  const realAssert = forgeAccess.assertRunForgeAccess;
  const spy = spyOn(forgeAccess, 'assertRunForgeAccess').mockImplementation(
    (deps, workflow, prepared, site) =>
      realAssert(deps, workflow, prepared, site, async () => undefined)
  );
  try {
    for (const given of [[], ['host=forge.example', 'path=o/given']]) {
      setUp('  host: forge.example\n  path: o/wrong\n');
      await fixture.start(run('kit-build', 'issue=7', ...given));
      setUp('  host: forge.example\n  path: o/right\n');
      await fixture.start([...run('kit-build'), '--supersedes', String(fixture.rows().at(-1)?.id)]);
    }
  } finally {
    spy.mockRestore();
  }
  expect(metadataOf(fixture).map(row => readSubrunMetadata(row).inputs?.path)).toEqual([
    'o/wrong',
    'o/right',
    'o/given',
    'o/given',
  ]);
});
