import { describe, expect, it, mock, spyOn } from 'bun:test';
import type { RunList } from '@archon/core/operations/run-list-operation';
import type { RunSummary } from '@archon/workflows/run-summary';
import type { RunStartOrigin } from '@archon/workflows/schemas/resource-start';
import { startOriginText, startOriginWithText } from '@archon/workflows/schemas/start-origin-text';
import { noRunCounts } from '@archon/workflows/schemas/workflow-run-listing';
import { runThroughput } from '@archon/workflows/throughput';
import { operationTextStore } from '../test-support/operation-text-store';
import { throughputEvents } from '../test-support/throughput-fixtures';
import type { OperationCall, OperationTextStore } from './operator-operations';
import { runListText } from './run-list-text';
import { workflowResultCommand } from './workflow-result';
import { listedThroughputLines, printRunThroughput } from './workflow-throughput';

type Call = Parameters<typeof runListText>[2];

const run = (id: string, over: Partial<RunSummary> = {}): RunSummary => ({
  id,
  workflow: 'review',
  pack: null,
  status: 'running',
  outcome: null,
  startedAt: new Date().toISOString(),
  completedAt: null,
  cancelledByNode: null,
  project: null,
  item: null,
  parentRunId: null,
  lastActivityAt: null,
  activeNodes: [],
  queuedNodes: [],
  origin: null,
  subject: null,
  owner: null,
  spend: { usd: null, inputTokens: null, outputTokens: null },
  operatorPause: null,
  stopRequested: null,
  ...over,
});
const text = (
  runs: RunSummary[],
  {
    input = { all: true },
    flags = {},
    store = {},
    ...over
  }: Partial<RunList> & {
    input?: Call['input'];
    flags?: OperationCall<never>['flags'];
    store?: Partial<OperationTextStore>;
  } = {}
): Promise<string> =>
  runListText(
    {
      project: null,
      runs,
      total: runs.length,
      counts: noRunCounts(),
      next: null,
      degraded: [],
      ...over,
    },
    operationTextStore(store),
    { input, flags }
  );
const rowOf = (listed: string, id: string): string =>
  listed.split('\n').find(row => row.startsWith(`  ${id}`)) ?? '';

describe('the run list as text', () => {
  it('heads the list with how many match, and says when it fell back to the whole install', async () => {
    const listed = await text([run('run-1234-rest')], { total: 40 });
    expect(listed).toMatch(
      /^\nRecent runs \(1 of 40\):\n\n {2}run-1234 {2}running {4}review {2}\([^\n]+\)\n$/
    );
    const note = '(not a registered project — showing all runs)';
    expect(listed).not.toContain(note);
    expect(await text([run('a')], { input: { project: 'web' } })).not.toContain(note);
    expect(await text([run('a')], { input: {} })).toStartWith(`${note}\n\nRecent runs`);
    expect(await text([], { input: {} })).toBe(`${note}\nNo workflow runs found.`);
  });

  it('shows the authored outcome beside the status, and the active nodes', async () => {
    const listed = await text([
      run('run-done', { status: 'completed', outcome: 'failed' }),
      run('run-live', {
        activeNodes: ['plan', 'review'],
        queuedNodes: [{ nodeId: 'review', provider: 'codex' }],
      }),
    ]);
    expect(rowOf(listed, 'run-done')).toContain('completed  review · authored outcome: failed');
    expect(rowOf(listed, 'run-live')).toContain(
      'active node(s): plan, review (waiting for a codex slot)'
    );
  });

  it('marks what an operator asked of a run, a stop ahead of a pause', async () => {
    const requested = {
      at: '2026-12-01T10:00:00.000Z',
      via: 'cli' as const,
      by: null,
      byProof: null,
      fromRun: null,
    };
    const operatorPause = { state: 'requested' as const, requested, pausedAt: null };
    const listed = await text([
      run('run-paus', { operatorPause: { ...operatorPause, state: 'paused' } }),
      run('run-askd', { operatorPause }),
      run('run-stop', { operatorPause, stopRequested: { at: requested.at, by: null } }),
    ]);
    expect(rowOf(listed, 'run-paus')).toContain(' · paused by an operator  (');
    expect(rowOf(listed, 'run-askd')).toContain(' · pause requested  (');
    expect(rowOf(listed, 'run-stop')).toContain('review · stopping  (');
  });

  it('prints each run its own whole item key and keeps later columns aligned', async () => {
    const LONG_KEY = 'acme/a-repository-name-longer-than-forty-chars#138';
    const item = (key: string) => ({ project: 'acme', key, title: 'Not in the text' });
    const listed = await text([
      run('run-long', { item: item(LONG_KEY) }),
      run('run-shrt', { item: item('acme/web#7') }),
      run('run-chld', { parentRunId: 'run-long' }),
    ]);
    expect(rowOf(listed, 'run-long')).toContain(`${LONG_KEY}  review`);
    expect(rowOf(listed, 'run-shrt')).toContain('acme/web#7');
    expect(rowOf(listed, 'run-chld')).not.toContain('#');
    const columns = ['run-long', 'run-shrt', 'run-chld'].map(id =>
      rowOf(listed, id).indexOf('review')
    );
    expect(new Set(columns).size).toBe(1);
    // With no run on an item there is no column.
    expect(rowOf(await text([run('run-none')]), 'run-none')).toContain(
      `${'running'.padEnd(9)}  review  (`
    );
  });

  it('quotes and cuts a message, and names why a binding started a run without one', async () => {
    const id = '1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d';
    const origins: RunStartOrigin[] = [
      { bindingId: 'b', cause: { kind: 'run_ended', runId: id, sourceInstanceId: 'b' } },
      { bindingId: 'b', cause: { kind: 'run_fired', runId: id, node: 'plan.fire' } },
      // A trigger named like its binding is not repeated.
      { bindingId: 'b', cause: { kind: 'receipt', receiptId: 'r', sourceInstanceId: 'b' } },
    ];
    const listed = await text([
      run('run-hand', { subject: 'Fix the login redirect' }),
      run('run-long', { subject: 'x'.repeat(61) }),
      ...origins.map((origin, n) =>
        run(`run-${String(n)}`, {
          origin: startOriginWithText(origin),
          subject: startOriginText(origin),
        })
      ),
    ]);
    expect(rowOf(listed, 'run-hand')).toContain('review · "Fix the login redirect"  (');
    expect(rowOf(listed, 'run-long')).toContain(`review · "${'x'.repeat(59)}…"  (`);
    for (const [n, origin] of origins.entries())
      expect(rowOf(listed, `run-${String(n)}`)).toContain(`review · ${startOriginText(origin)}  (`);
  });

  it('lists the open runs with the command that adopts each', async () => {
    const input = { open: true as const };
    const listed = await text(
      [run('run-open-full-id', { status: 'failed', subject: 'Not shown' })],
      { input, total: 7 }
    );
    expect(listed).toStartWith('\nOpen work (1):\n\n');
    expect(rowOf(listed, 'run-open')).toMatch(
      /^ {2}run-open {2}review {2}\(.+\) {2}adopt: workflow run --workflow <name> --project <project> --adopt run-open-full-id$/
    );
    expect(await text([], { input })).toBe(
      'No open workflow runs — nothing ended with work on the table.'
    );
  });

  it('names the runs it could not read', async () => {
    const degraded = [
      { type: 'degraded' as const, reason: 'run_unreadable' as const, runId: 'bad' },
    ];
    const listed = await text([run('good')], { degraded, total: 2 });
    expect(listed).toContain('Recent runs (2 of 2):');
    expect(listed).toContain('\nCould not be read: bad\n');
  });
});

describe('--throughput on the run list', () => {
  const flags = { throughput: true };

  it('reports each listed run and the models across them', async () => {
    const listEventsForRuns = mock(
      async () =>
        new Map([
          ['one', throughputEvents('one')],
          ['two', throughputEvents('two', 900, 3000)],
        ])
    );
    const listed = await text([run('one'), run('two')], { flags, store: { listEventsForRuns } });
    expect(listEventsForRuns).toHaveBeenCalledWith(
      ['one', 'two'],
      ['node_completed', 'node_failed', 'node_suspended'],
      { strict: true }
    );
    expect(listed).toContain('one effective throughput: 100.00 tok/s; 1 nodes without token data');
    expect(listed).toContain('two effective throughput: 150.00 tok/s; 1 nodes without token data');
    expect(listed).toContain(
      'Effective output throughput across listed runs (2 runs; recorded agent executions; not decode speed)'
    );
    expect(listed).toContain('claude/large: 250.00 tok/s; 2 nodes without token data');
  });

  it('reads a large page in bounded batches, and nothing for an empty one', async () => {
    const listEventsForRuns = mock(async () => new Map());
    const runs = Array.from({ length: 21 }, (_, i) => run(`run-${String(i)}`));
    await text(runs, { flags, store: { listEventsForRuns } });
    expect(
      listEventsForRuns.mock.calls.map(([ids]: unknown[]) => (ids as string[]).length)
    ).toEqual([20, 1]);
    listEventsForRuns.mockClear();
    expect(await text([], { flags, store: { listEventsForRuns } })).toContain('(0 runs;');
    expect(listEventsForRuns).not.toHaveBeenCalled();
  });

  it('fails the listing when a run cannot be measured', async () => {
    const damaged = throughputEvents('one');
    delete damaged[0]?.data.invocation;
    await expect(
      text([run('one')], {
        flags,
        store: { listEventsForRuns: async () => new Map([['one', damaged]]) },
      })
    ).rejects.toThrow(
      'Failed to read workflow throughput: Cannot compute throughput for run one: Node execution metadata is incomplete'
    );
  });
});

it('shows loop exclusions on attempts, runs and model summaries without inventing a rate', async () => {
  const events = [
    {
      workflow_run_id: 'one',
      step_name: 'implement',
      event_type: 'node_completed',
      data: {
        type: 'loop',
        provider: 'codex',
        model: 'large',
        duration_ms: 300000,
        tokens: { input: 1, output: 10000 },
      },
    },
  ];
  const output = spyOn(console, 'log').mockImplementation(() => {});
  try {
    printRunThroughput(runThroughput('one', events));
    const lines = await listedThroughputLines(
      {
        listEventsForRuns: async () =>
          new Map([['one', events]]) as unknown as Awaited<
            ReturnType<OperationTextStore['listEventsForRuns']>
          >,
      },
      ['one']
    );
    const shown = [
      ...output.mock.calls.map(call => String(call[0])),
      ...lines.of('one'),
      ...lines.after,
    ].join('\n');
    expect(shown).toContain('Run: unavailable; 1 loop nodes not measured');
    expect(shown).toContain('one effective throughput: unavailable; 1 loop nodes not measured');
    expect(shown).toContain('codex/large: unavailable; 1 loop nodes not measured');
    expect(shown).toContain('unavailable (loop duration may include approval pauses)');
    expect(shown).not.toContain('0.00 tok/s');
    expect(shown).not.toContain('without token data');
  } finally {
    output.mockRestore();
  }
});

describe('workflow result', () => {
  it('is refused when the run --project-of names is in no project', async () => {
    const run = { id: 'reader', codebase_id: null, output_root: null };
    const host = { deps: { store: { getWorkflowRun: async () => run } } };
    await expect(
      workflowResultCommand(
        host as unknown as Parameters<typeof workflowResultCommand>[0],
        'read',
        'reader',
        true
      )
    ).rejects.toMatchObject({
      refusal: {
        code: 'no_project',
        message: 'reader: the run --project-of names belongs to no project',
      },
      print: { beside: { runId: 'read' } },
    });
  });
});
