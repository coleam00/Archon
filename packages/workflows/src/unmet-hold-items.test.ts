import { expect, test } from 'bun:test';
import type { UnmetHoldQueueItem } from './attention-queue';
import { unmetHoldLines } from './unmet-hold-items';

const item = (key: string) => ({ id: `id-${key}`, projectKey: 'acme', key, title: null });

/** `held` waits for `awaited`, which needs someone because of `cause`. */
const unmet = (
  awaited: UnmetHoldQueueItem['until'],
  cause: UnmetHoldQueueItem['cause']
): UnmetHoldQueueItem => ({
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
  cause,
  why: 'what is wrong',
});

const PULL_REQUEST = 'https://forge.test/acme/app/pull/7';
const forPullRequest = { kind: 'pull_request_merged', pullRequest: PULL_REQUEST } as const;
const WITHDRAW = 'archon hold withdraw --project acme --item held --set-id h1';

/** What only the remedy of each cause says. */
const REMEDIES: Record<UnmetHoldQueueItem['cause']['kind'], string> = {
  item_ended: 'run --workflow <workflow>',
  pull_request_closed: 'reopen the pull request',
  pull_request_unreadable: 'repair what the first line says',
  waits_on_each_other: 'archon link withdraw --link <id>',
};
const cases: [UnmetHoldQueueItem['until'], UnmetHoldQueueItem['cause'], boolean][] = [
  // The awaited order cannot land because its part ended.
  [{ kind: 'item_landed', item: item('order') }, { kind: 'item_ended', item: item('part') }, true],
  [forPullRequest, { kind: 'pull_request_closed' }, true],
  [forPullRequest, { kind: 'pull_request_unreadable' }, false],
  [{ kind: 'item_landed', item: item('other') }, { kind: 'waits_on_each_other' }, true],
];
test.each(cases)('%j, %j: names what is wrong and that remedy alone', (until, cause, withdraws) => {
  const [first, , ...remedy] = unmetHoldLines(unmet(until, cause));
  expect(first).toEndWith('what is wrong');
  const said = remedy.join('\n');
  for (const [kind, text] of Object.entries(REMEDIES))
    expect({ kind, said: said.includes(text) }).toEqual({ kind, said: kind === cause.kind });
  expect(said.includes(WITHDRAW)).toBe(withdraws);
});

test('the item to work on again is the one that ended, not the order it is part of', () => {
  const lines = unmetHoldLines(
    unmet({ kind: 'item_landed', item: item('order') }, { kind: 'item_ended', item: item('part') })
  );
  expect(lines[2]).toEndWith('run --workflow <workflow> --project acme --item part');
});
