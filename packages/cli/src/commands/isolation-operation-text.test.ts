import { expect, test } from 'bun:test';
import { operationTextStore } from '../test-support/operation-text-store';
import { ISOLATION_OPERATION_TEXT } from './isolation-operation-text';

test('isolation list shows the full id of a paused container run', async () => {
  const runId = 'a1234567-89ab-4cde-8f01-23456789abcd';
  const listed = await ISOLATION_OPERATION_TEXT.isolationList.text(
    {
      projects: [],
      totalEnvironments: 0,
      containers: [
        {
          envId: 'env-1',
          codebaseName: 'notes',
          workingPath: '/w/notes',
          ageDays: 2,
          runId,
          runStatus: 'paused',
        },
      ],
    },
    operationTextStore()
  );
  expect(listed.split(/\s+/)).toContain(runId);
});
