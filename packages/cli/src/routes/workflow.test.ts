import { expect, mock, spyOn, test } from 'bun:test';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import {
  runWorkflowAnswer,
  runWorkflowAttention,
  runWorkflowCancel,
  runWorkflowPause,
  runWorkflowWait,
  type WorkflowRoute,
} from './workflow';
import { batchAnswerInput, overturnAnswerInput } from '../commands/workflow-answer-batch';

function route(positionals: string[], values: Record<string, unknown>) {
  const commands = {
    workflowCancelCommand: mock(async () => 0),
    workflowCancelItemCommand: mock(async () => 0),
    workflowWaitCommand: mock(async () => 0),
    workflowPauseCommand: mock(async () => 0),
    workflowAnswerBatchCommand: mock(async () => 0),
    workflowAnswerOverturnCommand: mock(async () => 0),
    workflowAnswerRefCommand: mock(async () => 0),
    workflowAttentionCommand: mock(async () => 0),
  };
  const context = {
    positionals: ['workflow', positionals[0] ?? '', ...positionals.slice(1)],
    values,
    command: 'workflow',
    subcommand: positionals[0],
    cwd: '/repo',
    effectiveCwd: '/repo',
    json: undefined,
    detachedRunConfig: undefined,
    inheritedEnv: {},
    forgeTrustedEnv: {},
    host: {} as WorkflowHost,
    commands: {
      ...commands,
      batchAnswerInput,
      overturnAnswerInput,
      WORKFLOW_ANSWER_BATCH_USAGE: 'usage',
    },
  } as unknown as WorkflowRoute;
  return { context, commands };
}

test.each([
  [['cancel', 'run-1'], { item: 'issue-42' }, 'Pass a run id or --item <key>, not both.'],
  [['cancel', 'run-1'], { 'all-runs': true }, '--all-runs applies with --item.'],
  [['wait'], { item: 'issue-42', 'all-runs': true }, '--all-runs applies to cancel and abandon.'],
])('%p %p refuses without acting', async (argv, values, message) => {
  const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const { context, commands } = route(argv, values);
    const run = argv[0] === 'wait' ? runWorkflowWait : runWorkflowCancel;
    expect(await run(context)).toBe(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain(message);
    for (const command of Object.values(commands)) expect(command).not.toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
  }
});

test('--item routes cancel to the item form with --all-runs', async () => {
  const { context, commands } = route(['cancel'], { item: 'issue-42', 'all-runs': true });
  expect(await runWorkflowCancel(context)).toBe(0);
  expect(commands.workflowCancelItemCommand).toHaveBeenCalledWith(
    context.host,
    'issue-42',
    '/repo',
    { json: undefined, allRuns: true }
  );
  expect(commands.workflowCancelCommand).not.toHaveBeenCalled();
});

test('pause passes the run id and the declared name, and refuses without a run id', async () => {
  const { context, commands } = route(['pause', 'run-1'], { as: 'ops' });
  expect(await runWorkflowPause(context)).toBe(0);
  expect(commands.workflowPauseCommand).toHaveBeenCalledWith(context.host, 'run-1', {
    json: undefined,
    cwd: '/repo',
    as: 'ops',
  });

  const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const missing = route(['pause'], {});
    expect(await runWorkflowPause(missing.context)).toBe(1);
    expect(missing.commands.workflowPauseCommand).not.toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
  }
});

test('answer --label routes to batch answer and --overturn routes to overturn', async () => {
  const batch = route(['answer'], {
    label: ['stage=triage'],
    recommended: true,
    as: 'attention-manager',
  });
  expect(await runWorkflowAnswer(batch.context)).toBe(0);
  expect(batch.commands.workflowAnswerBatchCommand).toHaveBeenCalledWith(
    batch.context.host,
    '/repo',
    {
      labels: ['stage=triage'],
      project: undefined,
      all: undefined,
      selection: { recommended: true },
      text: undefined,
      as: 'attention-manager',
    },
    undefined
  );

  const overturn = route(['answer'], {
    overturn: 'ask:ask-1',
    text: 'wrong recommendation',
    as: 'operator',
  });
  expect(await runWorkflowAnswer(overturn.context)).toBe(0);
  expect(overturn.commands.workflowAnswerOverturnCommand).toHaveBeenCalledWith(
    overturn.context.host,
    {
      ref: 'ask:ask-1',
      reason: 'wrong recommendation',
      as: 'operator',
    },
    undefined
  );

  const stats = route(['attention'], { overturns: true, label: ['stage=triage'], since: '7d' });
  expect(await runWorkflowAttention(stats.context)).toBe(0);
  expect(stats.commands.workflowAttentionCommand).toHaveBeenCalledWith(
    stats.context.host,
    '/repo',
    undefined,
    expect.objectContaining({
      overturns: true,
      labels: ['stage=triage'],
      since: '7d',
    })
  );

  const conflictScope = route(['answer'], {
    label: ['stage=triage'],
    project: 'widgets',
    all: true,
    recommended: true,
  });
  const errSpy = spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await runWorkflowAnswer(conflictScope.context)).toBe(1);
    expect(conflictScope.commands.workflowAnswerBatchCommand).not.toHaveBeenCalled();
  } finally {
    errSpy.mockRestore();
  }
});

test('answer --ref passes the read revision to the write boundary', async () => {
  const { context, commands } = route(['answer'], {
    ref: 'ask:ask-1',
    revision: '3',
    recommended: true,
  });
  expect(await runWorkflowAnswer(context)).toBe(0);
  expect(commands.workflowAnswerRefCommand).toHaveBeenCalledWith(
    context.host,
    {
      ref: 'ask:ask-1',
      selection: { recommended: true },
      expectedRevision: 3,
      text: undefined,
      as: undefined,
    },
    undefined
  );
});

test('answer --ref refuses a revision that is not a positive integer', async () => {
  const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const { context, commands } = route(['answer'], {
      ref: 'ask:ask-1',
      revision: '0',
      recommended: true,
    });
    expect(await runWorkflowAnswer(context)).toBe(1);
    expect(commands.workflowAnswerRefCommand).not.toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
  }
});

test('answer --revision without --ref is refused before dispatch', async () => {
  const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const { context, commands } = route(['answer'], {
      revision: '3',
      recommended: true,
    });
    expect(await runWorkflowAnswer(context)).toBe(1);
    expect(commands.workflowAnswerBatchCommand).not.toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
  }
});
