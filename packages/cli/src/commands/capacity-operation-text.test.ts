import { expect, test } from 'bun:test';
import { CAPACITY_OPERATION_TEXT } from './capacity-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const store = operationTextStore();

test('a set whose host drain failed names the retry, and only its undrained hosts wait for their own drain', async () => {
  const text = await CAPACITY_OPERATION_TEXT.capacitySet.text(
    {
      resource: 'gpu',
      limit: 2,
      previous: 1,
      drainedHosts: [],
      refusedStarts: [
        {
          receiptId: 'r-1',
          bindingId: 'timer',
          hostId: 'host-a',
          workflow: 'hello',
          itemKey: null,
          reason: 'launch_preparation_failed',
          reasonText: 'gone.',
          retryable: true,
          lines: ['the start of hello was refused: gone.', 'start it again: retry r-1'],
        },
      ],
      failures: [{ hostId: 'host-a', error: 'the executor did not start.' }],
      slot: {
        resource: 'gpu',
        limit: 2,
        source: 'install_config',
        holders: [],
        queued: [
          { requestId: 'r', hostId: 'host-a', workflowName: 'train' },
          { requestId: 's', hostId: 'host-b', workflowName: 'train' },
        ],
      },
      undrainedHosts: ['host-b'],
    },
    store
  );
  expect(text).not.toContain('No trigger file');
  expect(text).not.toContain('Drained');
  expect(text).toContain("Starts queued for host(s) host-b wait for that host's drain.");
  expect(text).toContain(
    'gpu is set to 2, but draining host host-a failed. Once its cause is fixed, retry with: archon trigger drain --host host-a\n  The cause: the executor did not start.'
  );
  expect(text).toContain(
    'gpu is set to 2, but the start of hello was refused: gone.\n  start it again: retry r-1'
  );
  expect(text).not.toContain('..');
});
