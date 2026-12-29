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
const cases: [UnmetHoldQueueItem['until'], UnmetHoldQueueItem['cause']][] = [
  // The awaited order cannot land because its part ended.
  [
    { kind: 'item_landed', item: item('order') },
    { kind: 'item_ended', item: item('part') },
  ],
  [forPullRequest, { kind: 'pull_request_closed' }],
  [forPullRequest, { kind: 'pull_request_unreadable', item: null }],
  // The recorded change of a part of the awaited order.
  [
    { kind: 'item_landed', item: item('order') },
    { kind: 'pull_request_unreadable', item: item('part') },
  ],
  [{ kind: 'item_landed', item: item('other') }, { kind: 'waits_on_each_other' }],
];
test.each(cases)(
  '%j, %j: names what is wrong, that remedy alone, and the way out',
  (until, cause) => {
    const [first, , ...remedy] = unmetHoldLines(unmet(until, cause));
    expect(first).toEndWith('what is wrong');
    const said = remedy.join('\n');
    for (const [kind, text] of Object.entries(REMEDIES))
      expect({ kind, said: said.includes(text) }).toEqual({ kind, said: kind === cause.kind });
    expect(said).toContain(WITHDRAW);
  }
);

test('the item to work on again is the one that ended, not the order it is part of', () => {
  const lines = unmetHoldLines(
    unmet({ kind: 'item_landed', item: item('order') }, { kind: 'item_ended', item: item('part') })
  );
  expect(lines[2]).toEndWith('run --workflow <workflow> --project acme --item part');
});

test('a wrong pull request is corrected where it was named: on the hold, or on the item whose change it is', () => {
  const remedy = (until: UnmetHoldQueueItem['until'], of: ReturnType<typeof item> | null) =>
    unmetHoldLines(unmet(until, { kind: 'pull_request_unreadable', item: of })).join('\n');
  const set = 'archon hold set --project acme --item held --until-pull-request <url>';
  const record = 'archon item change-record --project acme --item part --change <url>';
  const named = remedy(forPullRequest, null);
  // Withdrawing starts the held work, so the right wait is set before it.
  expect(named.indexOf(set)).toBeGreaterThan(-1);
  expect(named.indexOf(set)).toBeLessThan(named.indexOf(WITHDRAW));
  expect(named).not.toContain('change-record');
  const recorded = remedy({ kind: 'item_landed', item: item('order') }, item('part'));
  expect(recorded).toContain(record);
  expect(recorded).not.toContain(set);
});
