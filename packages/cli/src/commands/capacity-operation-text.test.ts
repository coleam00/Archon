import { expect, test } from 'bun:test';
import { CAPACITY_OPERATION_TEXT } from './capacity-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const store = operationTextStore();

test('a list names the paused runs waiting for a resource in the order they go, before its queue', async () => {
  const slot = {
    limit: 1,
    source: 'install_config' as const,
    holders: [],
    waiters: [],
    queued: [],
  };
  const since = '2026-12-28T21:39:22.000Z';
  const waiters = ['b', 'a'].map(runId => ({ runId, workflowName: 'plan', since }));
  const queued = [{ requestId: 'c', hostId: 'host', workflowName: 'plan' }];
  const text = await CAPACITY_OPERATION_TEXT.capacityList.text(
    {
      resources: [
        { ...slot, resource: 'idle' },
        { ...slot, resource: 'plan', waiters, queued },
      ],
    },
    store
  );
  expect(text.split('\n')).toEqual([
    'idle: 0 of 1 held (install config), 0 queued',
    'plan: 0 of 1 held (install config), 2 paused waiting to continue, 1 queued',
    `  run b (plan) waits to continue, first refused ${since}`,
    `  run a (plan) waits to continue, first refused ${since}`,
  ]);
});

test('a set whose host drain failed names the retry, and only its undrained hosts wait for their own drain', async () => {
  const text = await CAPACITY_OPERATION_TEXT.capacitySet.text(
    {
      resource: 'gpu',
      limit: 2,
      previous: 1,
      drainedHosts: [],
      refusedStarts: [
        {
          startId: 'start-1',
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
        waiters: [],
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

test('a set whose failures name no host tells a drain that could not run from an unread trigger file', async () => {
  const text = await CAPACITY_OPERATION_TEXT.capacitySet.text(
    {
      resource: 'gpu',
      limit: 2,
      previous: 1,
      drainedHosts: [],
      refusedStarts: [],
      failures: [{ notRun: true, error: 'the settings conflict.' }, { error: 'bad.json: no.' }],
      slot: null,
      undrainedHosts: [],
    },
    store
  );
  expect(text.split('\n').slice(1)).toEqual([
    'gpu is set to 2, but the drain after it could not run, so no waiting start was drained. Once its cause is fixed, run archon trigger drain --host <host> for each host archon trigger whoami lists under triggerHost.',
    '  The cause: the settings conflict.',
    'gpu is set to 2, but a trigger file did not read. Fix it, then run archon trigger drain --host <host> for the host it names.',
    '  The cause: bad.json: no.',
  ]);
});
