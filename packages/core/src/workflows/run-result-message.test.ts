// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as paths from '@archon/paths';
import { captureStubLogOutput } from '@archon/paths/test-utils';
import {
  finishNodeExecution,
  newNodeInvocation,
  startNodeExecution,
} from '@archon/workflows/node-execution';
import { serializeNodeStateRecord } from '@archon/workflows/node-record-serialization';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { makeRun } from '../test/orchestrator-agent-fixtures';
import { runResultMessage } from './run-result-message';

/**
 * Everything the card logs, as the production serializer writes it, so a row's text would show
 * up here if a warning carried it. The module caches its logger on first use, so this file runs
 * in its own process (`@archon-test-isolated`): a shared process would either hand the card the
 * real logger first or leak this `createLogger` spy into other tests.
 */
const logged = (() => {
  const logger = paths.createLogger('test');
  spyOn(paths, 'createLogger').mockReturnValue(logger);
  return captureStubLogOutput(logger).output;
})();

interface Answers {
  run?: WorkflowRun | null;
  events?: Map<string, WorkflowEventRow[]>;
  rejectRun?: Error;
}

function store(answers: Answers = {}) {
  return {
    getWorkflowRunStatus: async () => 'completed' as const,
    getWorkflowRun: async () => {
      if (answers.rejectRun) throw answers.rejectRun;
      return answers.run ?? null;
    },
    getWorkflowRunsByIds: async () => [],
    listUsageHistories: async () => answers.events ?? new Map<string, WorkflowEventRow[]>(),
  };
}

/** One executed AI node's record; `costRecorded: false` is a provider that cannot report cost. */
function agentEvent(
  runId: string,
  path: string,
  index: number,
  costRecorded: boolean
): WorkflowEventRow {
  const started = startNodeExecution({
    runId,
    path,
    node: { id: path, kind: 'agent', source: { kind: 'inline', prompt: 'p' } },
    invocation: newNodeInvocation(),
    provider: costRecorded ? 'claude' : 'codex',
  });
  const finished = finishNodeExecution(
    started,
    { status: 'completed' },
    { costUsd: costRecorded ? 0.125 : undefined, tokens: { input: 4, output: 2 } }
  );
  if (!costRecorded) finished.spend.costUsd = { source: 'unavailable', reason: 'unsupported' };
  return {
    ...serializeNodeStateRecord(finished),
    id: path,
    created_at: '2026-11-25T00:00:00Z',
    step_index: index,
  };
}

/** A settled run of two AI nodes, one of which cannot report cost when `partial`. */
function settledRun(partial: boolean): Answers {
  const run = makeRun({
    id: 'run-1',
    status: 'completed',
    metadata: { total_cost_usd: partial ? 0.125 : 0.25, total_tokens_in: 8, total_tokens_out: 4 },
  });
  const events = ['build', 'review'].map((path, index) =>
    agentEvent(run.id, path, index, !(partial && index === 1))
  );
  return { run, events: new Map([[run.id, events]]) };
}

/** A settled run whose only node reports no spend, so no usage metric applies to it. */
function runWithoutAiNodes(): Answers {
  const run = makeRun({ id: 'run-1', status: 'completed' });
  const started = startNodeExecution({
    runId: run.id,
    path: 'build',
    node: { id: 'build', kind: 'exec', runtime: 'sh', script: 'true' },
    invocation: newNodeInvocation(),
  });
  const event: WorkflowEventRow = {
    ...serializeNodeStateRecord(finishNodeExecution(started, { status: 'completed' })),
    id: 'build',
    created_at: '2026-11-25T00:00:00Z',
    step_index: 0,
  };
  return { run, events: new Map([[run.id, [event]]]) };
}

describe('runResultMessage', () => {
  beforeEach(() => {
    delete process.env.ARCHON_PUBLIC_URL;
  });
  afterEach(() => {
    delete process.env.ARCHON_PUBLIC_URL;
  });

  test.each([false, true])(
    'a settled card keeps its summary and states its usage coverage, partial=%s',
    async partial => {
      const answers = settledRun(partial);
      const message = await runResultMessage(store(answers), 'wf', 'run-1', {
        success: true,
        workflowRunId: 'run-1',
        summary: 'Authored summary',
      });
      expect(message).toContain('Authored summary');
      if (partial) expect(message).toContain('review: cost not recorded (unsupported)');
      else expect(message).toContain('recorded by all 2/2 AI nodes');
    }
  );

  test.each(['missing', 'rejected'] as const)(
    'a %s usage read degrades a settled card without changing its outcome',
    async failure => {
      const error = new Error('PRIVATE_ROW_TEXT');
      const message = await runResultMessage(
        store(failure === 'rejected' ? { rejectRun: error } : { run: null }),
        'wf',
        'run-1',
        { success: true, workflowRunId: 'run-1', summary: 'Authored summary' }
      );
      expect(message).toContain('Authored summary');
      expect(message).toContain('Usage: unavailable (persisted run unavailable)');
      expect(logged()).toContain('workflow_output_usage_unavailable');
      // A store read's message can quote a row's text, so the warning carries its name only.
      expect(logged()).not.toContain('PRIVATE_ROW_TEXT');
    }
  );

  test('a hand-off card carries no usage block', async () => {
    const message = await runResultMessage(store(settledRun(false)), 'wf', 'run-1', {
      success: false,
      handedOff: true,
      workflowRunId: 'run-1',
      observedStatus: 'failed',
      error: 'boom',
    });
    expect(message).toContain('failed');
    expect(message).not.toContain('Usage:');
  });

  test('a run with no AI node reports no usage block', async () => {
    const message = await runResultMessage(store(runWithoutAiNodes()), 'wf', 'run-1', {
      success: true,
      workflowRunId: 'run-1',
      summary: 'Authored summary',
    });
    expect(message).toBe('Authored summary');
  });

  test('the console link follows the usage block', async () => {
    process.env.ARCHON_PUBLIC_URL = 'https://archon.example.com';
    const message = await runResultMessage(store(settledRun(false)), 'wf', 'run-1', {
      success: true,
      workflowRunId: 'run-1',
      summary: 'Authored summary',
    });
    const lines = message?.split('\n') ?? [];
    expect(lines.at(-2)).toContain('recorded by all 2/2 AI nodes');
    expect(lines.at(-1)).toBe('View it: https://archon.example.com/console/r/run-1');
  });
});
