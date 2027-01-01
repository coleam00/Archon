import { expect, test } from 'bun:test';
import type { ObservedItemWait } from '@archon/workflows/webhook-source-plugin';
import type { OpenWait } from './open-waits';
import { createWaitReasons, type HeardOfWaits } from './wait-reasons';

const WAIT: ObservedItemWait = {
  workflowName: 'land',
  event: 'checks',
  about: 'c0ffee',
  subject: null,
  sinceCommit: null,
  itemKey: 'pr-7',
  runId: 'run-1',
  remote: null,
};

/** The reasons of `waits`, heard by sources that each bind them, and every write made. */
function reasonsOf(waits: ObservedItemWait[] = [WAIT]) {
  const writes: (string | null)[] = [];
  const open: OpenWait[] = waits.map((wait, index) => ({
    id: String(index),
    wait,
    deadlineAt: '2026-01-01T00:00:00.000Z',
    cannotEndReason: null,
  }));
  const reasons = createWaitReasons({
    recordItemWaitReason: async (id, reason) => {
      writes.push(reason);
      for (const entry of open) if (entry.id === id) entry.cannotEndReason = reason;
    },
  });
  const pass = async (heard: Record<string, Partial<HeardOfWaits>>) => {
    for (const [sourceInstanceId, read] of Object.entries(heard))
      reasons.heard(
        {
          sourceInstanceId,
          descriptions: [
            {
              bindingId: 'checks',
              event: 'checks',
              workflow: 'land',
              cwd: '/tmp/repo',
              reads: [{ kind: 'wait' }],
              delivered: false,
              wake: { workflow: 'land', wait: 'checks' },
            },
          ],
        },
        { waits, unserved: [], failedWaits: [], covered: new Set(), ...read }
      );
    await reasons.settle(open);
    return open.map(entry => entry.cannotEndReason);
  };
  return { pass, writes };
}

const { workflowName, event, about, itemKey } = WAIT;
const ref = { workflowName, event, about, itemKey };
const stuck = { unserved: [{ wait: ref, reason: 'unreadable' }] };
const read = { covered: new Set([WAIT]) };

test('a reason stands until a read succeeds, and is written only when it changes', async () => {
  const { pass, writes } = reasonsOf();
  expect(await pass({ a: stuck })).toEqual(['unreadable']);
  expect(await pass({ a: stuck })).toEqual(['unreadable']);
  // Another read may have covered the wait, but the one it needs failed.
  expect(await pass({ a: { failedWaits: [ref], ...read } })).toEqual(['unreadable']);
  // The source said nothing and read nothing: its bindings may be another project's.
  expect(await pass({ a: {} })).toEqual(['unreadable']);
  expect(await pass({ a: read })).toEqual([null]);
  expect(writes).toEqual(['unreadable', null]);
});

test('a source that can read the wait outweighs one that cannot, whichever was read last', async () => {
  const { pass, writes } = reasonsOf();
  expect(await pass({ a: stuck, b: read })).toEqual([null]);
  expect(await pass({ a: stuck })).toEqual([null]);
  expect(await pass({ b: stuck })).toEqual(['unreadable']);
  expect(await pass({ b: read })).toEqual([null]);
  expect(writes).toEqual(['unreadable', null]);
});

test('a reason that could be for either of two projects is stored for neither', async () => {
  const { pass } = reasonsOf([WAIT, { ...WAIT, runId: 'run-2' }]);
  expect(await pass({ a: stuck })).toEqual([null, null]);
});
