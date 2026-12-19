import { expect, test } from 'bun:test';
import {
  CONTINUATION_MODES,
  ITEM_STOPPED_METADATA_KEY,
  readContinuationMode,
  readItemStopped,
  readSuppliedRunInputs,
} from './run-metadata';

test.each(Object.values(CONTINUATION_MODES))('reads the schema-owned %s mode', mode => {
  expect(readContinuationMode({ continuation: { mode } })).toBe(mode);
});

test('absent continuation stamps preserve legacy behavior', () => {
  expect(readContinuationMode(undefined)).toBeUndefined();
  expect(readContinuationMode({})).toBeUndefined();
});

test.each([undefined, null, 'adopt', {}, { mode: 'unsupported' }, { mode: 7 }])(
  'rejects a present invalid continuation stamp: %j',
  continuation => {
    expect(() => readContinuationMode({ continuation })).toThrow(
      'Invalid recorded continuation metadata.'
    );
  }
);

// A run list serializes this for every row, so one row's unrelated corrupt metadata
// must not make it throw.
test('supplied inputs read past corrupt sub-run metadata and leave out unsupplied inputs', () => {
  expect(
    readSuppliedRunInputs({
      dispatch: { base_branch: 'dev', supplied_inputs: ['issue'] },
      inputs: { issue: '42', notes: 'from-default' },
      summary_declared_output_paths: 'not a path contract',
    })
  ).toEqual({ issue: '42' });
});

test('a stopped refusal with a reason a newer binary wrote reads, kept as its code and in order', () => {
  const entry = {
    receiptId: 'r-1',
    bindingId: 'b-1',
    workflow: 'review',
    refusedAt: '2026-12-01T10:00:00.000Z',
  };
  const refused = [
    { ...entry, reason: 'reason_from_a_newer_archon' },
    { ...entry, receiptId: 'r-2', reason: 'item_missing' },
  ];
  expect(readItemStopped({ [ITEM_STOPPED_METADATA_KEY]: { summary: null, refused } })).toEqual({
    summary: null,
    refused,
  });
});

test('a stopped refusal keeps who held its checkout, without a wait a newer binary named', () => {
  const entry = {
    receiptId: 'r-1',
    bindingId: 'restart',
    workflow: 'review',
    refusedAt: '2026-12-01T10:00:00.000Z',
    reason: 'checkout_refused',
  };
  const refused = [{ ...entry, checkoutHeld: { runId: 'run-1', waitingFor: 'a_newer_wait' } }];
  expect(readItemStopped({ [ITEM_STOPPED_METADATA_KEY]: { summary: null, refused } })).toEqual({
    summary: null,
    refused: [{ ...entry, checkoutHeld: { runId: 'run-1' } }],
  });
});
