// @archon-test-isolated
import { describe, expect, it } from 'bun:test';
import { liveUnknownOutcomes, unknownOutcomes } from './unknown-outcome';

const metadata = {
  node: { id: 'publish', kind: 'exec' as const, runtime: 'sh' as const },
  invocation: { id: 'inv-1', startedAt: '2026-09-22T10:00:00Z', loopPath: [], fanOutPath: [] },
  attempt: { id: 'attempt-1', startedAt: '2026-09-22T10:00:00Z' },
  binding: {},
  timing: { startedAt: '2026-09-22T10:00:00Z' },
  spend: {
    tokens: { source: 'unavailable' as const, reason: 'not_applicable' as const },
    costUsd: { source: 'unavailable' as const, reason: 'not_applicable' as const },
    stopReason: { source: 'unavailable' as const, reason: 'not_applicable' as const },
    numTurns: { source: 'unavailable' as const, reason: 'not_applicable' as const },
  },
  accounting: 'node' as const,
};
const run = { id: 'run-1', metadata: {} };
const row = (event_type: string, data: unknown, step_name = 'publish') => ({
  event_type,
  step_name,
  data,
});
const unknownFailure = row(
  'node_failed',
  JSON.stringify({ ...metadata, error: 'timed out', failure_kind: 'outcome_unknown' })
);
const completed = row('node_completed', JSON.stringify({ ...metadata, node_output: 'ok' }));

/** Data that holds no readable record: not JSON, not a record, or a record that fails its check. */
const unreadable = {
  not_json: '{"error":',
  not_record: '"x"',
  invalid: JSON.stringify({ ...metadata, attempt: undefined }),
} as const;

describe('unknownOutcomes over an unreadable node row', () => {
  for (const [failure, data] of Object.entries(unreadable)) {
    it(`a ${failure} latest row is a live unknown outcome, even behind a recorded one`, () => {
      expect(liveUnknownOutcomes(run, [unknownFailure, row('node_failed', data)])).toEqual([
        { path: 'publish', recordUnreadable: true },
      ]);
    });

    it(`a ${failure} completion as the only row is a live unknown outcome`, () => {
      expect(unknownOutcomes(run, [row('node_completed', data)])).toEqual([
        { path: 'publish', invocation: undefined, absorbedBy: undefined, recordUnreadable: true },
      ]);
    });

    it(`a ${failure} row a readable completion supersedes holds nothing`, () => {
      expect(liveUnknownOutcomes(run, [row('node_failed', data), completed])).toEqual([]);
    });
  }

  it('a recorded unknown outcome names its record as read', () => {
    expect(liveUnknownOutcomes(run, [unknownFailure])).toEqual([
      { path: 'publish', recordUnreadable: false },
    ]);
  });
});
