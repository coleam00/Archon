// @archon-test-isolated
/**
 * A result holds at a commit only when the checkout stayed there while the run gave it: a
 * later node, a parallel node, a dirty tree or another process moving it leaves none.
 * Real SQLite, every command in this process through its CLI route.
 */
import { expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { route } from '../test-support/cli-route';
import { detail, itemRuns, makeLandFixture, run } from '../test-support/item-results-fixture';

const track = trackTempRoots();

test('a result holds at no commit when the checkout moved after the verdict, or was dirty', async () => {
  const { fixture, commit, landed, land, reviews } = await makeLandFixture(track, 'moved');
  const x = await commit('x.txt');
  // The verdict is given at X, then a later node of the same run commits Y.
  await fixture.cli(route.run, run('review', 'after=commit'));
  const [moved] = await reviews();
  expect(moved?.resultCommit).toBeNull();
  expect((await detail(fixture, moved?.id)).terminal_record).toMatchObject({
    result_commit: { held: false, reason: 'moved' },
  });
  const { message } = await land();
  expect(message).toStartWith('the latest review holds at no commit, the change is now at ');
  expect(message).not.toContain(x);

  // A review that completes with an untracked file present holds at no commit.
  const z = await commit('z.txt');
  writeFileSync(join(fixture.projectRoot, 'untracked.txt'), 'not committed');
  await fixture.cli(route.run, run('review'));
  expect(await land()).toEqual({
    landed: null,
    message: `the latest review holds at no commit, the change is now at ${z}`,
  });
  expect(await landed()).toBeNull();
});

test('a result given while a parallel node committed holds at no commit', async () => {
  const { fixture, commit, landed, land, reviews } = await makeLandFixture(track, 'beside');
  await commit('x.txt');
  // The judge reads X; its sibling commits Y before the judge returns its verdict.
  await fixture.cli(route.run, run('review', 'beside=commit'));
  const [beside] = await reviews();
  expect(beside?.resultCommit).toBeNull();
  expect((await detail(fixture, beside?.id)).terminal_record).toMatchObject({
    result_commit: { held: false, reason: 'concurrent' },
  });
  expect((await land()).landed).toBeNull();
  expect(await landed()).toBeNull();
});

test('a run that skips the checkout rule holds at no commit when another process commits under it', async () => {
  const { fixture, commit } = await makeLandFixture(track, 'unlocked');
  await commit('x.txt');
  const checking = fixture.cli(route.run, run('check'));
  const marker = join(fixture.projectRoot, '.git', 'judging');
  for (let tries = 0; tries < 300 && !existsSync(marker); tries++) await Bun.sleep(100);
  expect(existsSync(marker)).toBe(true);
  await commit('y.txt');
  await checking;
  const [checked] = (await itemRuns(fixture)).filter(read => read.workflow === 'check');
  expect(checked?.resultCommit).toBeNull();
  expect((await detail(fixture, checked?.id)).terminal_record).toMatchObject({
    result_commit: { held: false, reason: 'moved' },
  });
});
