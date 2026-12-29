import { expect, test } from 'bun:test';
import type { UnmetHoldQueueItem } from './attention-queue';
import { unmetHoldLines } from './unmet-hold-items';

const item = (key: string) => ({ id: `id-${key}`, projectKey: 'acme', key, title: null });

/** `held` waits for `awaited`, and `why` says that cannot happen. */
const unmet = (awaited: UnmetHoldQueueItem['until'], why: string): UnmetHoldQueueItem => ({
  kind: 'unmet_hold',
  ref: 'unmet-hold:h1',
  project: null,
  item: item('held'),
  priority: false,
  revision: 1,
  labels: {},
  pausedAt: '2026-12-01T10:00:00.000Z',
  hold: {
    id: 'h1',
    target: { scope: 'item', item: item('held'), project: null },
    setBy: 'stage',
    setAt: '2026-12-01T10:00:00.000Z',
    reason: null,
    setId: 'h1',
  },
  until: awaited,
  why,
});

// The awaited item is the one to start again only when it is itself what ended.
test.each([
  ['an ended item', 'b', 'b ended without a merge'],
  ['an order with an ended part', 'ord', 'ord cannot land: its part q1 ended without a merge'],
  ['a loop', 'd', 'd waits, as part of held, for d'],
])('%s: each way on names its case, and no command names the awaited item', (_, awaited, why) => {
  const [cause, , withdraw, ...rest] = unmetHoldLines(
    unmet({ kind: 'item_landed', item: item(awaited) }, why)
  );
  expect(cause).toEndWith(why);
  expect(withdraw).toContain('hold withdraw --project acme --item held --set-id h1');
  const [ended, , loop] = rest;
  expect(ended).toStartWith('or, when the first line names an item that ended,');
  expect(ended).toContain('--item <the item that ended>');
  expect(loop).toStartWith('or, when it names items that wait on each other,');
  expect(loop).toContain('archon link withdraw --link <id>');
  expect(rest.join('\n')).not.toContain(`--item ${awaited}`);
});

test('a wait for a pull request names it, and says to reopen it or repair its read', () => {
  const pullRequest = 'https://forge.test/acme/app/pull/7';
  const [cause, , withdraw, ...rest] = unmetHoldLines(
    unmet({ kind: 'pull_request_merged', pullRequest }, 'the pull request was closed')
  );
  expect(cause).toContain(pullRequest);
  expect(withdraw).toContain('--set-id h1');
  expect(rest[0]).toContain('reopen it');
  expect(rest[1]).toContain('repair');
  expect(rest.join()).not.toContain('--workflow');
});
