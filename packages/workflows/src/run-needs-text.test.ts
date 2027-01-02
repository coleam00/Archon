// @archon-test-isolated
import { describe, expect, test } from 'bun:test';
import { limitFields } from './attention-queue-item';
import { mockWorkflowRun } from './dag/test-utils';
import { CLI_WORKFLOW_SURFACE, type WorkflowCommandSurface } from './deps';
import type { LimitFailure } from './node-record-reader';
import { rowNeeds } from './run-needs';
import { runNeedLines } from './run-needs-text';
import type { WorkflowRun, WorkflowRunStatus } from './schemas/workflow-run';

const CHAT = {};
const ID = 'run-1';

const operatorPause = { requested: { by: null, via: 'cli', at: '2026-12-01T10:00:00.000Z' } };

const row = (status: WorkflowRunStatus, metadata: Record<string, unknown>): WorkflowRun => ({
  ...mockWorkflowRun(ID),
  status,
  metadata,
});

/** What a view prints of `run` from its row, and the usage limit its failure recorded. */
function lines(surface: WorkflowCommandSurface, run: WorkflowRun, limit?: LimitFailure): string[] {
  const needs = rowNeeds(run);
  const items = needs.items.map(item =>
    item.kind === 'usage_limit' && limit !== undefined ? { ...item, ...limitFields(limit) } : item
  );
  return runNeedLines(surface, run, { ...needs, items }, { subRuns: 'always' });
}

/** A run paused at a usage-limit wait on node `build`. */
const limitedRun = row('paused', {
  wait: {
    owner: 'node',
    nodeId: 'build',
    kind: 'quota',
    pauseId: 'pause-1',
    waitingSince: '2026-12-01T10:00:00.000Z',
    resumeAt: '2026-12-01T11:00:00.000Z',
  },
});

describe('runNeedLines', () => {
  test('each stalled node lists its calls, and the CLI-only next steps come once on every surface', () => {
    const call = (streamId: string, nodeId: string) => ({
      streamId,
      nodeId,
      provider: 'claude',
      toolCallId: 't1',
      name: 'Bash',
      title: 'bun test',
      startedAt: '2026-12-01T10:00:00.000Z',
      lastProgressAt: '2026-12-01T10:00:00.000Z',
      raisedAt: '2026-12-01T10:05:00.000Z',
      thresholdMs: 60_000,
    });
    const run = row('running', { tool_call_attention: [call('s1', 'build'), call('s2', 'lint')] });
    const chat = lines(CHAT, run);
    expect(chat).toEqual([
      'Tool calls need attention; work remains running.',
      expect.stringMatching(/^build: no progress on its open calls for /),
      expect.stringMatching(/^open call: Bash: bun test \(running /),
      expect.stringMatching(/^lint: no progress on its open calls for /),
      expect.stringMatching(/^open call: Bash: bun test \(running /),
      'Inspect: `archon workflow logs run-1`',
      "End the run's stalled turns, which discards their unfinished work: archon workflow end-turn --run run-1; or keep waiting: the run is still running",
    ]);
    expect(lines(CLI_WORKFLOW_SURFACE, run)).toEqual(chat);
  });

  test('an operator-paused run asks only for a resume; a gate beside it is history', () => {
    const run = row('paused', {
      pause_cause: 'operator',
      operator_pause: { ...operatorPause, pausedAt: '2026-12-01T10:01:00.000Z' },
      approval: { nodeId: 'review', message: 'Ship it?' },
    });
    expect(lines(CHAT, run)).toEqual([
      'Paused by an operator (cli) at 2026-12-01T10:01:00.000Z',
      'Resume: `archon workflow resume --run run-1`',
    ]);
  });

  test('a requested pause on a running run says when it takes effect', () => {
    const run = row('running', { operator_pause: operatorPause });
    expect(lines(CHAT, run)).toEqual([
      'Pause requested by an operator (cli) at 2026-12-01T10:00:00.000Z; takes effect when the running nodes, loop rounds and list items finish',
    ]);
  });

  test('a usage-limit wait says when it retries, and how to retry sooner or stop', () => {
    const run = limitedRun;
    expect(lines(CHAT, run)).toEqual([
      "Waiting out a provider usage or rate limit at 'build'; tries again by itself at 2026-12-01T11:00:00.000Z",
      'Retry sooner: `archon workflow resume --run run-1`',
      'Stop it: `archon workflow abandon --run run-1`',
    ]);
    // A failure that recorded a provider but no credential names the provider and offers no
    // switch: a switch releases nothing it cannot name.
    expect(lines(CHAT, run, { provider: 'claude' })).toEqual([
      "Waiting out the claude usage or rate limit at 'build'; tries again by itself at 2026-12-01T11:00:00.000Z",
      'Retry sooner: `archon workflow resume --run run-1`',
      'Stop it: `archon workflow abandon --run run-1`',
    ]);
  });

  test('a usage-limit wait whose failure recorded a stored credential names it and the switch', () => {
    const printed = lines(CHAT, limitedRun, {
      provider: 'claude',
      credential: { vendor: 'anthropic', source: 'archon', name: 'work' },
    });
    expect(printed).toEqual([
      "Waiting out the claude usage or rate limit on anthropic credential 'work' at 'build'; tries again by itself at 2026-12-01T11:00:00.000Z",
      "credentialUse (on the CLI: `archon credential use --vendor anthropic --name <name>`, or `archon credential use --vendor anthropic --name <name> --project <id|name|key>` for a project's default) sets another anthropic default; it goes again on the next wake pass",
      'Retry sooner: `archon workflow resume --run run-1`',
      'Stop it: `archon workflow abandon --run run-1`',
    ]);
  });

  test("a usage-limit wait on the provider's own login says to store a credential before the switch", () => {
    const printed = lines(CHAT, limitedRun, {
      provider: 'claude',
      credential: { vendor: 'anthropic', source: 'native' },
    });
    expect(printed[0]).toContain("on the provider's own anthropic login at 'build'");
    expect(printed[1]).toContain('archon ai key set anthropic --name <name>');
    expect(printed[2]).toStartWith(
      'credentialUse (on the CLI: `archon credential use --vendor anthropic'
    );
    expect(printed.slice(3)).toEqual([
      'Retry sooner: `archon workflow resume --run run-1`',
      'Stop it: `archon workflow abandon --run run-1`',
    ]);
  });

  test("a run waiting on its sub-run sends the operator to the sub-run's attention read", () => {
    const blocked = row('paused', {
      wait: {
        owner: 'node',
        nodeId: 'review',
        kind: 'children',
        pauseId: 'p1',
        waitingSince: '2026-08-28T10:00:00.000Z',
        childRunIds: ['child-1'],
      },
    });
    expect(lines(CHAT, blocked)).toEqual([
      "Waiting on sub-run child-1 at 'review'; this run continues by itself when it finishes.",
      'What it needs, and how to answer it: `archon workflow attention child-1`',
    ]);
  });

  test('a run blocked on many sub-runs stays one size and points at the attention list', () => {
    const childRunIds = Array.from({ length: 500 }, (_, index) => `child-${String(index)}`);
    const printed = lines(
      CHAT,
      row('paused', {
        wait: {
          owner: 'node',
          nodeId: 'review',
          kind: 'children',
          pauseId: 'p1',
          waitingSince: '2026-12-01T10:00:00.000Z',
          childRunIds,
        },
      })
    );
    // Two lines however wide: the count, then the attention list, from its project or anywhere.
    expect(printed).toHaveLength(2);
    expect(printed[0]).toContain('500 sub-runs');
    expect(printed[1]).toContain('`archon workflow attention --project <project>`');
    expect(printed.join('\n')).not.toMatch(/approve|reject|respond|run id/);
    // It names no stored field.
    expect(printed.join('\n')).not.toContain('metadata');
  });

  test('a terminal run needs nothing', () => {
    expect(lines(CHAT, row('completed', {}))).toEqual([]);
  });

  test('a run a host gave up on offers only what the store accepts, as the surface spells it', () => {
    const given = {
      ...limitedRun,
      metadata: {
        ...limitedRun.metadata,
        continuation_given_up: {
          path: '/gone/source',
          at: '2026-12-01T12:00:00.000Z',
          attempts: 3,
          cursor: {
            kind: 'wait',
            nodeId: 'build',
            resumeAt: '2026-12-01T11:00:00.000Z',
            pauseId: 'pause-1',
          },
        },
      },
    };
    const printed = lines({ formatWorkflowCommand: command => `/runs ${command}` }, given);
    expect(printed).toEqual([
      'Needs a look: a host stopped resuming it after 3 failed reads of its frozen workflow source (/gone/source) at 2026-12-01T12:00:00.000Z. Resume it on a host that can read it with /runs resume --run run-1, or abandon it with /runs abandon --run run-1.',
      'Resume: `/runs resume --run run-1`',
      'Abandon: `/runs abandon --run run-1`',
    ]);
  });

  test('a run paused on sub-runs that could not be read never says that it continues by itself', () => {
    const blocked = row('paused', {
      wait: {
        owner: 'node',
        nodeId: 'review',
        kind: 'children',
        pauseId: 'p1',
        waitingSince: '2026-12-01T10:00:00.000Z',
        childRunIds: ['child-1'],
      },
    });
    const unread = (what: 'attention' | 'sub_runs') =>
      runNeedLines(
        CHAT,
        blocked,
        { items: [], subRuns: [], unread: { what, error: new Error('down') } },
        { subRuns: 'always' }
      );
    expect(unread('sub_runs')).toEqual(['Sub-run facts unavailable — see logs']);
    expect(unread('attention')).toEqual(['Attention could not be read in full — see logs']);
  });
});
