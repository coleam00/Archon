/**
 * What an attention rule remembers and waits for, look by look, with no store; and that a process
 * with no rule to follow does nothing. Starts and the rule's own work are
 * `db/attention-rules.conformance.ts`.
 */
import { expect, test } from 'bun:test';
import type {
  AttentionRuleEntry,
  AttentionRuleMemory,
} from '@archon/workflows/schemas/attention-rule';
import {
  attentionRules,
  handed,
  type LookFacts,
  type OpenItem,
  owedAfter,
  rememberedAfter,
} from './attention-rules';
import type { AttentionBinding } from './trigger-files';

const ADDED = '2027-01-01T08:00:00.000Z';
const at = (minute: number): string => new Date(Date.parse(ADDED) + minute * 60_000).toISOString();

const open = (ref: string, openedAt: string | null, more: Partial<AttentionRuleEntry> = {}) =>
  ({
    entry: { ref, kind: 'ask', openedAt, ...more },
    change: { kind: 'ask', ref, project: 'acme/widgets', item: null },
    work: null,
  }) satisfies OpenItem;

type Memory = Pick<AttentionRuleMemory, 'since' | 'entries'>;
const look = (memory: Memory | null, listed: OpenItem[], facts: Partial<LookFacts> = {}): Memory =>
  rememberedAfter(memory, listed, {
    since: ADDED,
    own: new Set(),
    isHeld: () => false,
    ...facts,
  });
const withStanding = ({ entries }: Memory, standing: string): string[] =>
  entries.filter(entry => entry.standing === standing).map(({ ref }) => ref);
const waiting = (memory: Memory): string[] => withStanding(memory, 'waiting');
/** The memory once a start was told of everything that waits. */
const started = (memory: Memory): Memory => ({
  ...memory,
  entries: handed(
    memory.entries,
    memory.entries.filter(({ standing }) => standing === 'waiting')
  ),
});

test('a rule just added starts nothing for what was open, and does for what opens after', () => {
  const first = look(null, [open('before', at(-1)), open('undated', null), open('after', at(1))]);
  expect(waiting(first)).toEqual(['after']);
  // Later looks go by what was seen, so an entry that records no time, or an old one, counts.
  const second = look(first, [open('before', at(-1)), open('lost', null), open('late', at(-5))]);
  expect(waiting(second)).toEqual(['late', 'lost']);
});

test('entries that open in the gap wait together, and one settled before the start does not', () => {
  const five = ['a', 'b', 'c', 'd', 'e'].map(ref => open(ref, at(1)));
  const all = look(look(null, []), five);
  expect(waiting(all)).toEqual(['a', 'b', 'c', 'd', 'e']);
  expect(waiting(look(all, five.slice(2)))).toEqual(['c', 'd', 'e']);
  expect(waiting(look(all, []))).toEqual([]);
});

test('an entry the last start was told of waits again only once it opens again', () => {
  const told = started(look(look(null, []), [open('q', at(1))]));
  expect(waiting(look(told, [open('q', at(1))]))).toEqual([]);
  // Closed and opened again with the same date, when a look saw it closed.
  expect(waiting(look(look(told, []), [open('q', at(1))]))).toEqual(['q']);
  // Opened again between two looks: its date is later.
  expect(waiting(look(told, [open('q', at(2))]))).toEqual(['q']);
  // A date that moves back, and then to where it was, opened nothing.
  const back = look(told, [open('q', at(0))]);
  expect(waiting(back)).toEqual([]);
  expect(waiting(look(back, [open('q', at(1))]))).toEqual([]);
});

test('a lost owner is new again when another execution of the run is lost', () => {
  const lost = (claim: string) => open('run:1', null, { kind: 'owner_lost', claim });
  const told = started(look(look(null, []), [lost('first')]));
  expect(waiting(look(told, [lost('first')]))).toEqual([]);
  expect(waiting(look(told, [lost('second')]))).toEqual(['run:1']);
});

test('a start settles what the one before was told of', () => {
  const told = started(look(look(null, []), [open('q', at(1))]));
  const next = started(look(told, [open('q', at(1)), open('r', at(2))]));
  expect(withStanding(next, 'handed')).toEqual(['r']);
  expect(withStanding(next, 'known')).toEqual(['q']);
});

test('a start settles what the one before was told of only when that one ran', () => {
  const told = started(look(look(null, []), [open('q', at(1)), open('r', at(1))]));
  const next = (latest: 'never_ran' | 'over') => ({
    ...told,
    entries: handed(owedAfter(told.entries, latest), [{ ref: 'r', kind: 'ask' }]),
  });
  expect(waiting(next('never_ran'))).toEqual(['q']);
  expect(withStanding(next('over'), 'known')).toEqual(['q']);
  expect(withStanding(next('never_ran'), 'handed')).toEqual(['r']);
});

test("the rule's own work never waits, not when it opens again either", () => {
  const own = open('own', at(1));
  const first = look(look(null, []), [own], { own: new Set([own]) });
  expect(waiting(first)).toEqual([]);
  const again = open('own', at(2));
  expect(waiting(look(first, [again], { own: new Set([again]) }))).toEqual([]);
});

test('a changed file keeps what waited and starts nothing for what it had not seen', () => {
  const before = look(look(null, []), [open('q', at(1))]);
  const changed = look(before, [open('q', at(1)), open('unseen', at(5))], { since: at(10) });
  expect(waiting(changed)).toEqual(['q']);
  expect(changed.since).toBe(at(10));
  // Another machine's copy of the file is older: that is no change.
  expect(look(changed, [open('q', at(1))], { since: ADDED }).since).toBe(at(10));
});

test('an entry nobody can say is closed is kept, and the same list again changes nothing', () => {
  const listed = [open('b', at(1)), open('a', null, { host: 'here' })];
  const memory = look(look(null, []), listed);
  expect(look(memory, [...listed].reverse())).toEqual(memory);
  // Another machine cannot list `a`, so it neither closes it nor sees it open again.
  const elsewhere = look(memory, [open('b', at(1))], {
    isHeld: ({ host }) => host === 'here',
  });
  expect(elsewhere).toEqual(memory);
});

test('with no rule on a host it drains, a process subscribes to nothing and looks at nothing', async () => {
  const touched = new Proxy(
    {},
    {
      get: (_target, key) => {
        throw new Error(`read ${String(key)}`);
      },
    }
  );
  const host = { deps: { store: touched }, records: { isolation: touched, codebases: touched } };
  const rules = await attentionRules(
    host as unknown as Parameters<typeof attentionRules>[0],
    hostId => hostId === 'here',
    async () => {
      throw new Error('subscribed');
    }
  );
  rules.follow([]);
  rules.follow([
    { file: '/t/a.json', since: new Date(), config: {}, binding: { hostId: 'other' } },
  ] as unknown as AttentionBinding[]);
  const until = new AbortController();
  let due = false;
  const waited = rules.due(until.signal).then(() => {
    due = true;
  });
  await Bun.sleep(20);
  expect(due).toBe(false);
  until.abort();
  await waited;
  expect(await rules.look()).toEqual({ started: [], failures: [], news: [] });
  await rules.stop();
});
