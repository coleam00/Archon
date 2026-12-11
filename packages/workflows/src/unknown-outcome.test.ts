// @archon-test-isolated
import { describe, expect, it } from 'bun:test';
import { composeFanOutScopeSegment } from './fan-out-identity';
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

  // Only a readable completion of the fan-out is evidence that its join absorbed an instance's
  // failure: an unreadable one, even superseded by a readable start, proves nothing.
  it('an unreadable fan-out completion does not absorb an instance failure', () => {
    const scope = composeFanOutScopeSegment('fan', []);
    const write = `${scope}__abc__write`;
    const instanceFailure = row(
      'node_failed',
      JSON.stringify({
        ...metadata,
        invocation: { ...metadata.invocation, fanOutPath: [{ scope, identity: 'abc' }] },
        error: 'timed out',
        failure_kind: 'outcome_unknown',
      }),
      write
    );
    const fanStart = row('node_started', JSON.stringify({ ...metadata }), 'fan');
    expect(
      liveUnknownOutcomes(run, [instanceFailure, row('node_completed', '{', 'fan'), fanStart])
    ).toEqual([{ path: write, recordUnreadable: false }]);
    const joined = row('node_completed', JSON.stringify({ ...metadata, node_output: '' }), 'fan');
    expect(liveUnknownOutcomes(run, [instanceFailure, joined, fanStart])).toEqual([]);
  });

  it('a recorded unknown outcome names its record as read', () => {
    expect(liveUnknownOutcomes(run, [unknownFailure])).toEqual([
      { path: 'publish', recordUnreadable: false },
    ]);
  });
});
