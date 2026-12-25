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
  rejectEvents?: Error;
}

function store(answers: Answers = {}) {
  const reads = { run: 0, history: 0 };
  return {
    reads,
    // Only an unsuccessful result reads the status, so it answers with the run's own.
    getWorkflowRunStatus: async () => answers.run?.status ?? 'failed',
    getWorkflowRun: async () => {
      reads.run += 1;
      if (answers.rejectRun) throw answers.rejectRun;
      return answers.run ?? null;
    },
    getWorkflowRunsByIds: async () => [],
    listUsageHistories: async () => {
      reads.history += 1;
      if (answers.rejectEvents) throw answers.rejectEvents;
      return answers.events ?? new Map<string, WorkflowEventRow[]>();
    },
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
function settledRun(partial: boolean, status: WorkflowRun['status'] = 'completed'): Answers {
  const run = makeRun({
    id: 'run-1',
    status,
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

  test.each([false, true])(
    'a failed settled card reports the failure and its usage coverage, partial=%s',
    async partial => {
      const message = await runResultMessage(store(settledRun(partial, 'failed')), 'wf', 'run-1', {
        success: false,
        workflowRunId: 'run-1',
        error: 'boom',
      });
      expect(message).toContain('Workflow **wf** failed: boom');
      if (partial) expect(message).toContain('review: cost not recorded (unsupported)');
      else expect(message).toContain('recorded by all 2/2 AI nodes');
    }
  );

  test.each(['missing', 'rejected', 'rejected-history'] as const)(
    'a %s usage read degrades a settled card without changing its outcome',
    async failure => {
      const result = {
        success: true,
        workflowRunId: 'run-1',
        summary: 'Authored summary',
      } as const;
      const settled = await runResultMessage(store(settledRun(false)), 'wf', 'run-1', result);
      const error = new Error('PRIVATE_ROW_TEXT');
      const answers =
        failure === 'missing'
          ? { run: null }
          : failure === 'rejected'
            ? { rejectRun: error }
            : { ...settledRun(false), rejectEvents: error };
      const loggedBefore = logged().length;
      const degraded = await runResultMessage(store(answers), 'wf', 'run-1', result);
      const warnings = logged().slice(loggedBefore);
      // The card still says what the run produced, and adds one line instead of a report.
      expect(degraded?.split('\n\n')[0]).toBe(settled?.split('\n\n')[0]);
      expect(degraded?.split('\n')).toHaveLength(3);
      expect(result).toEqual({
        success: true,
        workflowRunId: 'run-1',
        summary: 'Authored summary',
      });
      expect(warnings).toContain('workflow_output_usage_unavailable');
      // A store read's message can quote a row's text, so the warning carries its name only.
      expect(warnings).not.toContain('PRIVATE_ROW_TEXT');
    }
  );

  test('a hand-off card carries no usage block and reads no usage', async () => {
    const handOff = store(settledRun(false));
    const message = await runResultMessage(handOff, 'wf', 'run-1', {
      success: false,
      handedOff: true,
      workflowRunId: 'run-1',
      observedStatus: 'failed',
      error: 'boom',
    });
    expect(message).toContain('failed');
    expect(message).not.toContain('Usage:');
    expect(handOff.reads).toEqual({ run: 0, history: 0 });
  });

  test('a run with no AI node reports no usage block', async () => {
    const message = await runResultMessage(store(runWithoutAiNodes()), 'wf', 'run-1', {
      success: true,
      workflowRunId: 'run-1',
      summary: 'Authored summary',
    });
    expect(message).toBe('Authored summary');
  });

  test('the console link ends the card', async () => {
    process.env.ARCHON_PUBLIC_URL = 'https://archon.example.com';
    const message = await runResultMessage(store(settledRun(false)), 'wf', 'run-1', {
      success: true,
      workflowRunId: 'run-1',
      summary: 'Authored summary',
    });
    const lines = message?.split('\n') ?? [];
    expect(message).toContain('Authored summary');
    expect(lines.at(-1)).toBe('View it: https://archon.example.com/console/r/run-1');
  });

  test('a failed settled card hides error details on publicThreads surfaces', async () => {
    const failed = {
      success: false as const,
      workflowRunId: 'run-1',
      error: 'ENOENT: /srv/operator/secret/worktree/missing.txt',
    };
    const publicMessage = await runResultMessage(
      store(settledRun(false, 'failed')),
      'wf',
      'run-1',
      failed,
      { capabilities: { publicThreads: true } }
    );
    expect(publicMessage).toContain('Workflow **wf** failed.');
    expect(publicMessage).toContain('The server log has the details.');
    expect(publicMessage).not.toContain('/srv/operator/secret');

    const privateMessage = await runResultMessage(
      store(settledRun(false, 'failed')),
      'wf',
      'run-1',
      failed
    );
    expect(privateMessage).toContain('/srv/operator/secret/worktree/missing.txt');
  });
});
