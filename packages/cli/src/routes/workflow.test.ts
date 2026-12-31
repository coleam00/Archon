import { expect, mock, test } from 'bun:test';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { runWorkflowWait, type WorkflowRoute } from './workflow';
import { WrongUse } from '../utils/wrong-use';

function route(positionals: string[], values: Record<string, unknown>) {
  const commands = {
    workflowWaitCommand: mock(async () => 0),
    workflowWaitItemCommand: mock(async () => 0),
  };
  const context = {
    positionals: ['workflow', positionals[0] ?? '', ...positionals.slice(1)],
    values,
    command: 'workflow',
    subcommand: positionals[0],
    cwd: '/repo',
    effectiveCwd: '/repo',
    json: undefined,
    inheritedEnv: {},
    forgeTrustedEnv: {},
    host: {} as WorkflowHost,
    commands,
  } as unknown as WorkflowRoute;
  return { context, commands };
}

test('wait refuses a run id and --item together without acting', async () => {
  const { context, commands } = route(['wait', 'run-1'], { item: 'issue-42' });
  await expect(runWorkflowWait(context)).rejects.toThrow(
    new WrongUse('Pass a run id or --item <key>, not both.')
  );
  for (const command of Object.values(commands)) expect(command).not.toHaveBeenCalled();
});
