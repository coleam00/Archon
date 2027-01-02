// @archon-test-isolated
/**
 * A stage a run's end starts works on the checkout that run left: build, then a read-only
 * check on the built commit, then a stage that adds to the build on its branch, through
 * run-ended bindings with `checkout: "ended-run"`. Real git and SQLite; every command and
 * every start it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { itemReadSchema } from '@archon/workflows/item-read';
import {
  makeFixture,
  metadata,
  PROJECT,
  settledRuns,
  startBuild,
} from '../test-support/checkout-handoff-fixture';
import { route } from '../test-support/cli-route';

const track = trackTempRoots();

describe('a stage on the checkout the ended run left', () => {
  test('build, check, carry on: the next stage adds to the build on its branch; the check works on a branch of its own', async () => {
    const fixture = await makeFixture(
      track,
      'loop',
      `echo "$(git branch --show-current) $(git rev-parse HEAD)" > "$ROOT/checked"
printf '{"outcome": "return"}'`
    );
    fixture.bind('check-after-build', 'build', 'built', 'check');
    fixture.bind('carry-on-after-return', 'check', 'return', 'carry-on');
    await startBuild(fixture);
    const all = await settledRuns(fixture, 3);
    expect(all.map(run => [run.workflow_name, run.status])).toEqual([
      ['build', 'completed'],
      ['check', 'completed'],
      ['carry-on', 'completed'],
    ]);
    const [build, check, carryOn] = all;
    const worktree = build?.working_path ?? '';
    const branch = fixture.git('-C', worktree, 'branch', '--show-current');
    const built = fixture.git('rev-parse', `${branch}~1`);

    // The next stage started on the build's commit, in its worktree, and added to its branch.
    expect(carryOn?.working_path).toBe(worktree);
    expect(readFileSync(join(fixture.root, 'carry-on'), 'utf8').trim()).toBe(`${branch} ${built}`);
    expect(fixture.git('log', '--format=%s', `main..${branch}`).split('\n')).toEqual([
      'carry on',
      'build 1',
    ]);

    // The check saw the commit the build ended on, in a checkout of its own.
    const [checkBranch, checked] = readFileSync(join(fixture.root, 'checked'), 'utf8')
      .trim()
      .split(' ');
    expect(checked).toBe(built);
    expect(checkBranch).not.toBe(branch);
    expect(check?.working_path).not.toBe(worktree);

    // The build's end handed its worktree on, so its release was held.
    expect(metadata(build).worktree_disposition).toMatchObject({
      disposition: 'retained',
      reason: 'in_use',
    });
    expect(existsSync(worktree)).toBe(true);
    expect(metadata(check).checkout_handoff).toMatchObject({ runId: build?.id, lane: 'copy' });
    // Through the check, the hand-off still names the build whose checkout it is.
    expect(metadata(carryOn).checkout_handoff).toMatchObject({
      runId: build?.id,
      branch,
      lane: 'continue',
    });
    // A refused fire of this rule sends the operator to these fields for the run to adopt.
    const shown = await fixture.cli(route.get, ['workflow', 'get', check?.id ?? '', '--json']);
    expect(JSON.parse(shown.stdout).checkout).toMatchObject({ from: build?.id, copy: true });

    // Every run measures from where the build's branch was cut: the check on its own copy
    // shows the size of the build it took.
    const read = await fixture.cli(route.item, [
      'item',
      'get',
      '--project',
      PROJECT,
      '--item',
      'issue-1',
      '--json',
    ]);
    const sizes = itemReadSchema.parse(JSON.parse(read.stdout)).runs.map(run => run.changeSize);
    const base = fixture.git('merge-base', 'main', branch);
    const first = { base, commit: built, files: 1, added: 1, removed: 0 };
    const second = {
      base,
      commit: fixture.git('rev-parse', branch),
      files: 2,
      added: 2,
      removed: 0,
    };
    expect(sizes).toEqual([first, first, second]);
  });

  test('a stage reading a file setting that names a file only the ended run committed starts on its checkout', async () => {
    const fixture = await makeFixture(track, 'file-setting', 'true');
    const pack = join(fixture.repo, '.archon', 'workflows', 'chain');
    mkdirSync(join(pack, '.pack'), { recursive: true });
    mkdirSync(join(pack, 'read-build'), { recursive: true });
    writeFileSync(join(pack, '.pack', 'pack.yaml'), 'inputs:\n  brief:\n    file: true\n');
    writeFileSync(
      join(pack, 'read-build', 'read-build.yaml'),
      'name: read-build\ndescription: Read what the build wrote.\nnodes:\n  - id: read\n    bash: cat "$INPUTS_BRIEF"\n'
    );
    // The build names its file by the commit count it sees, one more than main has now.
    const built = `build-${String(Number(fixture.git('rev-list', '--count', 'HEAD')) + 1)}.txt`;
    mkdirSync(join(fixture.repo, '.archon', 'packs'));
    writeFileSync(
      join(fixture.repo, '.archon', 'packs', 'chain.yaml'),
      `settings:\n  brief: ${built}\n`
    );
    fixture.git('add', '.');
    fixture.git('commit', '-qm', 'pack');
    fixture.git('push', '-q', 'origin', 'main');
    fixture.bind('read-after-build', 'build', 'built', 'read-build');

    await startBuild(fixture);
    expect((await settledRuns(fixture, 2)).map(run => [run.workflow_name, run.status])).toEqual([
      ['build', 'completed'],
      ['read-build', 'completed'],
    ]);
    // The project checkout never had the file: only the handed-on checkout does.
    expect(existsSync(join(fixture.repo, built))).toBe(false);
  });
});
