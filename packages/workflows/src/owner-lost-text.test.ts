import { expect, test } from 'bun:test';
import { ownerLostMoves, ownerLostMovesText, type OwnerLostRun } from './owner-lost-text';

const stopRequested = { at: '2026-12-01T10:00:00.000Z', by: null };
const resume = 'continue it: archon workflow resume --run r1';
const abandon = 'end it: archon workflow abandon --run r1';

test.each<[string, Omit<OwnerLostRun, 'id'>, string[], string]>([
  [
    'nobody asked to stop',
    { status: 'running' },
    ['resume', 'abandon'],
    `${resume}, or ${abandon}`,
  ],
  [
    'asked to stop',
    { status: 'paused', stopRequested },
    ['abandon'],
    'end it once its processes are gone: archon workflow abandon --run r1',
  ],
  ['that never began', { status: 'pending' }, ['abandon'], abandon],
  [
    'admitted as a start that nobody runs',
    { status: 'pending', start: { requestId: 'r1', hostId: 'h1' } },
    ['execute', 'abandon'],
    `start it: archon start execute r1 --host h1, or ${abandon}`,
  ],
])('the moves of a lost run %s', (_, run, moves, text) => {
  expect(ownerLostMoves(run).map(({ move }) => move)).toEqual(moves as never);
  expect(ownerLostMovesText({ ...run, id: 'r1' })).toBe(text);
});
