import { expect, test } from 'bun:test';
import { registerSecret } from '@archon/paths/credential-redaction';
import type { WorkflowHost } from './host-store';
import { recordAdmittedLaunchFailure } from './admitted-launch-failure';

test('a failed launch records its error with a secret Archon knows masked', async () => {
  registerSecret('launch-failure-secret');
  const recorded: string[] = [];
  const store = {
    failWorkflowRun: async (_id: string, error: string) => {
      recorded.push(error);
      return { failed: true };
    },
  };
  await recordAdmittedLaunchFailure(
    { store } as unknown as WorkflowHost['deps'],
    'run-1',
    new Error('setup.sh failed: token launch-failure-secret was refused'),
    undefined
  );
  expect(recorded).toHaveLength(1);
  expect(recorded[0]).toContain('setup.sh failed');
  expect(recorded[0]).not.toContain('launch-failure-secret');
});
