import { describe, expect, test } from 'bun:test';
import { runAttentionLines, stopCause } from './attention-text';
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
      'Resume: `archon workflow resume --run run-1`',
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
      'Retry sooner: `archon workflow resume --run run-1`',
      'Stop it: `archon workflow abandon --run run-1`',
    ]);
  });

  test("a run waiting on its sub-run sends the operator to the sub-run's attention read", () => {
    const blocked: RunAttentionInput = {
      id: ID,
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'review',
          kind: 'children',
          pauseId: 'p1',
          waitingSince: '2026-08-28T10:00:00.000Z',
          childRunIds: ['child-1'],
        },
      },
    };
    expect(runAttentionLines(CHAT, blocked)).toEqual([
      "Waiting on sub-run child-1 at 'review'; this run continues by itself when it finishes.",
      'What it needs, and how to answer it: `archon workflow attention child-1`',
    ]);
  });

  test('a run blocked on many sub-runs stays one size and points at the attention list', () => {
    const childRunIds = Array.from({ length: 500 }, (_, index) => `child-${String(index)}`);
    const lines = runAttentionLines(CHAT, gateRun({ type: 'fan_out', childRunIds }));
    // Two lines however wide: the count, then the attention list, from its project or anywhere.
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('500 sub-runs');
    expect(lines[1]).toContain('`archon workflow attention --all`');
    expect(lines.join('\n')).not.toMatch(/approve|reject|respond|run id/);
    // It names no stored field: this parent, paused by an older build, has no `metadata.wait`.
    expect(lines.join('\n')).not.toContain('metadata');
  });

  test('a terminal run needs nothing', () => {
    expect(runAttentionLines(CHAT, { id: ID, status: 'completed', metadata: {} })).toEqual([]);
  });
});

describe('stopCause', () => {
  const refusal = {
    receiptId: 'r-1',
    bindingId: 'b-1',
    workflow: 'review',
    refusedAt: '2026-12-01T10:00:00.000Z',
  };

  test('says each cause in words, joined, without naming the run', () => {
    expect(
      stopCause({
        limit: {
          name: 'fix-loop',
          starts: 2,
          granted: 1,
          used: 3,
          bindingId: 'b-0',
          workflow: 'fix',
        },
        refused: [
          { ...refusal, reason: 'no_default_provider' },
          {
            ...refusal,
            workflow: 'ship',
            reason: 'launch_preparation_failed',
            binding: {
              file: 'triggers/ship.yaml',
              reason: 'it names no stage ship',
              fix: 'edit it',
            },
          },
        ],
        handOffIncomplete: [{ file: 'triggers/a.yaml', reason: 'bad yaml', fix: 'edit it' }],
      })
    ).toBe(
      "its start of fix was refused at start limit 'fix-loop': 3 of 3 starts used" +
        ' and the start of review was refused: no default AI provider is set' +
        ' and the start of ship was refused: it names no stage ship' +
        ' and its hand-off may be incomplete: a trigger file that may bind its end does not read'
    );
  });

  test('is undefined for a stop that records no cause', () => {
    expect(stopCause({})).toBeUndefined();
  });
});
