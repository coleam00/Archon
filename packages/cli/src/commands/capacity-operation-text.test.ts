import { expect, test } from 'bun:test';
import { CAPACITY_OPERATION_TEXT } from './capacity-operation-text';

const store = {
  getWorkflowRun: async () => null,
  listQueuedStartsOffHosts: async () => [],
  getProjectByKey: async () => null,
};

test('a set whose host drain failed names the retry, and only its undrained hosts wait for their own drain', async () => {
  const text = await CAPACITY_OPERATION_TEXT.capacitySet.text(
    {
      resource: 'gpu',
      limit: 2,
      previous: 1,
      drainedHosts: [],
      failures: [{ hostId: 'host-a', error: 'the executor did not start' }],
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
    'gpu is set to 2, but draining host host-a failed: the executor did not start. Retry with: archon trigger drain --host host-a'
  );
});
