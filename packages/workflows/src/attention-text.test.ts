import { describe, expect, test } from 'bun:test';
import { runAttentionLines } from './attention-text';
import { CLI_WORKFLOW_SURFACE } from './deps';
import type { RunAttentionInput } from './schemas/run-attention';

const CHAT = {};
const ID = 'run-1';

const gateRun = (approval: Record<string, unknown>): RunAttentionInput => ({
  id: ID,
  status: 'paused',
  metadata: { approval: { nodeId: 'review', message: 'Ship it?', ...approval } },
});

const operatorPause = { requested: { by: null, via: 'cli', at: '2026-12-01T10:00:00.000Z' } };

describe('runAttentionLines', () => {
  test('a gate with authored decisions is answered by respond, never approve', () => {
    const run = gateRun({
      type: 'approval',
      decisionsAuthored: true,
      decisions: [{ id: 'ship' }, { id: 'rework', label: 'Send back' }],
    });
    expect(runAttentionLines(CHAT, run)).toEqual([
      "Waiting for a response at gate 'review': Ship it?",
      'ship: `archon workflow respond run-1 ship [text]`',
      'Send back (rework): `archon workflow respond run-1 rework [text]`',
    ]);
    const cli = runAttentionLines(CLI_WORKFLOW_SURFACE, run).join('\n');
    expect(cli).toContain('`archon workflow respond run-1 ship [text]`');
    expect(cli).not.toContain('approve');
  });

  test('a plain gate is answered by approve or reject', () => {
    expect(runAttentionLines(CLI_WORKFLOW_SURFACE, gateRun({}))).toEqual([
      "Waiting for a response at gate 'review': Ship it?",
      'Approve: `archon workflow approve run-1 [text]`',
      'Reject: `archon workflow reject run-1 <reason>`',
    ]);
  });

  test('a stall lists each call and the CLI-only next steps on every surface', () => {
    const run: RunAttentionInput = {
      id: ID,
      status: 'running',
      metadata: {
        tool_call_attention: [
          {
            streamId: 's1',
            nodeId: 'build',
            provider: 'claude',
            toolCallId: 't1',
            name: 'Bash',
            title: 'bun test',
            startedAt: '2026-12-01T10:00:00.000Z',
            lastProgressAt: '2026-12-01T10:00:00.000Z',
            raisedAt: '2026-12-01T10:05:00.000Z',
            thresholdMs: 60_000,
          },
        ],
      },
    };
    const chat = runAttentionLines(CHAT, run);
    expect(chat[0]).toBe('Tool calls need attention; work remains running.');
    expect(chat[1]).toMatch(/^build · claude · Bash: bun test \(running \d+s; no progress \d+s\)$/);
    expect(chat.slice(2)).toEqual([
      'Inspect: `archon workflow logs run-1`',
      "End the run's stalled turns, which discards their unfinished work: archon workflow end-turn run-1; or keep waiting: the run is still running",
    ]);
    expect(runAttentionLines(CLI_WORKFLOW_SURFACE, run).slice(2)).toEqual(chat.slice(2));
  });

  test('an operator-paused run asks only for a resume; a gate beside it is history', () => {
    const run: RunAttentionInput = {
      id: ID,
      status: 'paused',
      metadata: {
        pause_cause: 'operator',
        operator_pause: { ...operatorPause, pausedAt: '2026-12-01T10:01:00.000Z' },
        approval: { nodeId: 'review', message: 'Ship it?' },
      },
    };
    expect(runAttentionLines(CHAT, run)).toEqual([
      'Paused by an operator (cli) at 2026-12-01T10:01:00.000Z',
      'Resume: `archon workflow resume run-1`',
    ]);
  });

  test('a requested pause on a running run says when it takes effect', () => {
    const run: RunAttentionInput = {
      id: ID,
      status: 'running',
      metadata: { operator_pause: operatorPause },
    };
    expect(runAttentionLines(CHAT, run)).toEqual([
      'Pause requested by an operator (cli) at 2026-12-01T10:00:00.000Z; takes effect when the running nodes finish',
    ]);
  });

  test('a usage-limit wait says when it retries, and how to retry sooner or stop', () => {
    const run: RunAttentionInput = {
      id: ID,
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'build',
          kind: 'quota',
          pauseId: 'pause-1',
          waitingSince: '2026-12-01T10:00:00.000Z',
          resumeAt: '2026-12-01T11:00:00.000Z',
        },
      },
    };
    expect(runAttentionLines(CHAT, run)).toEqual([
      "Waiting out a provider usage or rate limit at 'build'; tries again by itself at 2026-12-01T11:00:00.000Z",
      'Retry sooner: `archon workflow resume run-1`',
      'Stop it: `archon workflow abandon run-1`',
    ]);
  });

  test('a run blocked on a sub-run points at the sub-run', () => {
    expect(
      runAttentionLines(CHAT, gateRun({ type: 'child_workflow', childRunId: 'child-1' }))
    ).toEqual([
      "Waiting on sub-run child-1 at 'review'; continues when that run finishes",
      'Show the sub-run: `archon workflow get child-1`',
    ]);
  });

  test('a run blocked on fan-out sub-runs names each of them', () => {
    expect(
      runAttentionLines(CHAT, gateRun({ type: 'fan_out', childRunIds: ['child-1', 'child-2'] }))
    ).toEqual(["Waiting on sub-runs child-1, child-2 at 'review'; continues when they finish"]);
  });

  test('pinned gate answers carry the occurrence of the pause shown', () => {
    const lines = runAttentionLines(
      CLI_WORKFLOW_SURFACE,
      gateRun({ pauseId: 'gate-1', decisionsAuthored: true, decisions: [{ id: 'ship' }] }),
      { pinGateAnswers: true }
    );
    expect(lines).toContain(
      'ship: `archon workflow respond run-1 ship --occurrence gate-1 [text]`'
    );
  });

  test('a terminal run needs nothing', () => {
    expect(runAttentionLines(CHAT, { id: ID, status: 'completed', metadata: {} })).toEqual([]);
  });
});
