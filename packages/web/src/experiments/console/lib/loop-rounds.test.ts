import { describe, expect, test } from 'bun:test';
import type { LoopRound } from '../primitives/event';
import { roundsOf, shownRound } from './loop-rounds';

const graph = [
  { id: 'outer', loopGroup: null },
  { id: 'outer.inner', loopGroup: 'outer' },
  { id: 'outer.inner.check', loopGroup: 'outer.inner' },
];

/** A round that started one step at `minute`: `[1]` is an outer round, `[1, 2]` an inner one. */
function round([outer, inner]: [number, number?], minute: number): LoopRound {
  return {
    loop_group_path: [
      { groupId: 'outer', iteration: outer },
      ...(inner === undefined ? [] : [{ groupId: 'inner', iteration: inner }]),
    ],
    nodes: [
      {
        node_id: inner === undefined ? 'outer.inner' : 'outer.inner.check',
        state: 'completed',
        started_at: `2026-10-05T10:${String(minute).padStart(2, '0')}:00Z`,
      },
    ],
  };
}

const iterations = (r: LoopRound | null) => r?.loop_group_path.map(f => f.iteration);

describe('the rounds of a loop', () => {
  const rounds = [
    round([1], 1),
    round([1, 1], 2),
    round([1, 2], 3),
    round([2], 4),
    round([2, 1], 5),
  ];

  test('a loop inside a loop has the rounds of the outer round shown, and no others', () => {
    const outer = roundsOf('outer', graph, rounds, []);
    expect(outer.map(iterations)).toEqual([[1], [2]]);
    const inFirst = roundsOf('outer.inner', graph, rounds, [{ groupId: 'outer', iteration: 1 }]);
    expect(inFirst.map(iterations)).toEqual([
      [1, 1],
      [1, 2],
    ]);
    // An inner round is chosen with the outer round around it.
    const chosen = rounds[1]?.loop_group_path ?? [];
    expect(iterations(shownRound(outer, chosen))).toEqual([1]);
    expect(iterations(shownRound(inFirst, chosen))).toEqual([1, 1]);
  });

  test('the current round is the last to start, also after a resume began again from round 1', () => {
    expect(iterations(shownRound([round([1], 1), round([2], 2)], null))).toEqual([2]);
    expect(iterations(shownRound([round([1], 9), round([2], 2)], null))).toEqual([1]);
  });
});
