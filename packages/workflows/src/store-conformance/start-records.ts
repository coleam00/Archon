/** What a store records of a start and what its cause handed over (`IStartRecordStore`). */
import { expect, test } from 'bun:test';
import { RUN_ENDED_SOURCE_ACTOR } from '../schemas/resource-start';
import type { WorkflowStoreHarness } from '../store-conformance';

export function describeStartRecordConformance(getHarness: () => WorkflowStoreHarness): void {
  test('the record of a start holds its cause and what its event filled, not what its binding fixes', async () => {
    const { store } = getHarness();
    const start = { receiptId: crypto.randomUUID(), bindingId: 'binding' };
    const cause = crypto.randomUUID();
    await store.acceptStartReceipt({
      receipt: {
        id: start.receiptId,
        sourceInstanceId: 'source',
        deliveryId: null,
        contentDigest: 'digest',
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: { source: RUN_ENDED_SOURCE_ACTOR, id: cause },
      },
      outcome: 'matched',
      bindings: [
        {
          bindingId: start.bindingId,
          bindingRevision: null,
          hostId: 'host',
          runAsUserId: 'operator',
          resource: 'resource',
          overlap: 'queue',
          launch: {
            cwd: '/conformance',
            workflowName: 'conformance',
            inputs: { mode: 'fixed' },
            isolation: { kind: 'in-place' },
          },
          eventInputs: { branch: '', pr: 12 },
        },
      ],
    });
    const unknown = { ...start, receiptId: crypto.randomUUID() };
    expect(await store.readStartRecords([start, unknown])).toEqual([
      {
        ...start,
        startId: expect.any(String),
        workflow: 'conformance',
        itemKey: null,
        cause: { kind: 'run_ended', runId: cause, sourceInstanceId: 'source' },
        inputs: { branch: '', pr: 12 },
        refusal: null,
      },
    ]);
  });
}
