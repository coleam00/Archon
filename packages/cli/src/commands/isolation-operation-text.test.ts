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

test('isolation list does not deny the containers it lists under a project to repair', async () => {
  const listed = await ISOLATION_OPERATION_TEXT.isolationList.text(
    {
      projects: [
        {
          codebaseId: 'cb-1',
          repositoryUrl: null,
          path: 'code/notes',
          problem: { kind: 'relative_path', message: 'repair it' },
          environments: [],
        },
      ],
      totalEnvironments: 0,
      containers: [
        {
          envId: 'env-1',
          codebaseName: 'notes',
          workingPath: '/w/notes',
          ageDays: 2,
          runId: null,
          runStatus: null,
        },
      ],
    },
    operationTextStore()
  );
  expect(listed).toContain('Problem: repair it');
  expect(listed).toContain('No active worktree environments.');
  expect(listed).not.toContain('No active isolation environments.');
});
