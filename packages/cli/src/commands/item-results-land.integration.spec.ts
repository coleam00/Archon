// @archon-test-isolated
/**
 * A land stage merges only the commit its approval holds at, reading the latest verdict
 * at that commit.
 * Real SQLite, every command in this process through its CLI route.
 */
import { expect, test } from 'bun:test';
import { trackTempRoots } from '@archon/paths/test-utils';
import { route } from '../test-support/cli-route';
import { detail, itemRuns, makeLandFixture, run } from '../test-support/item-results-fixture';

const track = trackTempRoots();

test('a land stage merges only the commit its approval holds at', async () => {
  const { fixture, commit, landed, land, reviews, checkout } = await makeLandFixture(track, 'land');
  const x = await commit('x.txt');
  await fixture.cli(route.run, run('review'));
  expect(await land()).toEqual({ landed: x, message: null });

  // The change moves on: the approval at X does not hold at Y.
  const y = await commit('y.txt');
  const refused = await fixture.cli(route.run, run('land'));
  expect(refused).toContain(`no completed run of \`review\` holds at ${y.slice(0, 12)}`);
  expect(refused).toContain(`holds at ${x.slice(0, 12)}`);
  const lastLand = (await itemRuns(fixture)).at(-1);
  expect((await detail(fixture, lastLand?.id)).terminal_record.returns.value).toEqual({
    landed: null,
    message: `the latest review holds at ${x}, the change is now at ${y}`,
  });
  expect(await landed()).toBe(x);

  // A later review at Y does not replace the one that holds at X.
  await fixture.cli(route.run, run('review'));
  await checkout(x);
  expect(await land()).toEqual({ landed: x, message: null });
  expect((await reviews()).map(read => read.resultCommit)).toEqual([x, y]);
});

test('a land stage reads the latest verdict at its commit and refuses a rejecting one', async () => {
  const { fixture, commit, landed, land } = await makeLandFixture(track, 'verdict');
  const x = await commit('x.txt');
  await fixture.cli(route.run, run('review'));
  await fixture.cli(route.run, run('review', 'verdict=return'));
  expect(await land()).toEqual({ landed: null, message: `review at ${x} returned return` });
  // Once the change moves on, the land names where the rejecting review holds, not an approval.
  const y = await commit('y.txt');
  expect(await land()).toEqual({
    landed: null,
    message: `the latest review holds at ${x}, the change is now at ${y}`,
  });
  expect(await landed()).toBeNull();
});

test('a land stage merges the commit its approval was read at, not where its checkout moved', async () => {
  const { fixture, commit, landed, land } = await makeLandFixture(track, 'land-moves');
  const x = await commit('x.txt');
  await fixture.cli(route.run, run('review'));
  expect(await land('move=commit')).toEqual({ landed: x, message: null });
  expect(await landed()).toBe(x);
});
