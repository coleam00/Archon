// @archon-test-isolated
/**
 * A stage a run's end starts works on the checkout that run left: build, then a read-only
 * check on the built commit, then build again on the same branch, through run-ended
 * bindings with `checkout: "ended-run"`. Real git and SQLite; every command and every start
 * it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { itemReadSchema } from '@archon/workflows/item-read';
import {
  bindLoop,
  makeFixture,
  metadata,
  settledRuns,
  startBuild,
} from '../test-support/checkout-handoff-fixture';
import { route } from '../test-support/cli-route';

const track = trackTempRoots();

describe('a stage on the checkout the ended run left', () => {
  test('build, check, build: the second build adds to the first on its branch; checks work on a branch of their own', async () => {
    // Two commits on top of main pass: the first build is returned, the second passes.
    const fixture = await makeFixture(
      track,
      'loop',
      `echo "$(git branch --show-current) $(git rev-parse HEAD)" >> "$ROOT/checks"
if [ "$(git rev-list --count HEAD)" -ge 3 ]; then printf '{"outcome": "pass"}'; else printf '{"outcome": "return"}'; fi`
    );
    bindLoop(fixture);
    await startBuild(fixture);
    const all = await settledRuns(fixture, 5);
    expect(all.map(run => [run.workflow_name, run.status])).toEqual([
      ['build', 'completed'],
      ['check', 'completed'],
      ['build', 'completed'],
      ['check', 'completed'],
      ['land', 'completed'],
    ]);
    const [build1, check1, build2, check2, land] = all;
    const worktree = build1?.working_path ?? '';
    const branch = fixture.git('-C', worktree, 'branch', '--show-current');

    // Both builds and the land worked in one worktree; the branch holds both builds' commits.
    expect([build2?.working_path, land?.working_path]).toEqual([worktree, worktree]);
    expect(fixture.git('log', '--format=%s', `main..${branch}`).split('\n')).toEqual([
      'build 2',
      'build 1',
    ]);
    const tip = fixture.git('rev-parse', branch);
    expect(readFileSync(join(fixture.root, 'landed'), 'utf8').trim()).toBe(`${branch} ${tip}`);

    // Each check saw the commit the build before it ended on, in a checkout of its own.
    const seen = readFileSync(join(fixture.root, 'checks'), 'utf8').trim().split('\n');
    expect(seen.map(line => line.split(' ')[1])).toEqual([
      fixture.git('rev-parse', `${branch}~1`),
      tip,
    ]);
    for (const [index, check] of [check1, check2].entries()) {
      expect(check?.working_path).not.toBe(worktree);
      expect(seen[index]?.split(' ')[0]).not.toBe(branch);
    }

    // The first build's end handed its worktree on, so its release was held.
    expect(metadata(build1).worktree_disposition).toMatchObject({
      disposition: 'retained',
      reason: 'in_use',
    });
    expect(existsSync(worktree)).toBe(true);
    expect(metadata(build2).checkout_handoff).toMatchObject({
      runId: build1?.id,
      branch,
      lane: 'continue',
    });
    expect(metadata(check2).checkout_handoff).toMatchObject({ runId: build2?.id, lane: 'copy' });

    // Every run measures from where the first build's branch was cut: a check on its own
    // copy, and the land after it, show the size of the build they took.
    const read = await fixture.cli(route.runs, ['workflow', 'runs', '--item', 'issue-1', '--json']);
    const sizes = itemReadSchema.parse(JSON.parse(read.stdout)).runs.map(run => run.changeSize);
    const base = fixture.git('merge-base', 'main', branch);
    const first = {
      base,
      commit: fixture.git('rev-parse', `${branch}~1`),
      files: 1,
      added: 1,
      removed: 0,
    };
    const second = { base, commit: tip, files: 2, added: 2, removed: 0 };
    expect(sizes).toEqual([first, first, second, second, second]);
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
