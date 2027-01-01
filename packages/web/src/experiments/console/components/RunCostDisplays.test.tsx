import { afterEach, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { type Run, toDetailRun, toListedRun } from '../primitives/run';
import { costReport, detailFixture, detailRun, listedRun } from '../primitives/run.test-fixtures';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';
import { ActiveRunCard } from './ActiveRunCard';
import { ConsoleWorkflowResultCard } from './ConsoleWorkflowResultCard';
import { RecentRunRow } from './RecentRunRow';
import { RunDetailHeader } from './RunDetailHeader';
import { RunFinishedLine } from './RunLifecycle';

/** The displays of a run read by itself, which carries the server's usage report. */
const detailDisplays = [
  {
    name: 'detail header',
    render: (run: Run) => <RunDetailHeader run={run} projectName="Archon" projectId={undefined} />,
  },
  {
    name: 'result card',
    render: (run: Run) => (
      <ConsoleWorkflowResultCard runId={run.id} workflowName={run.workflow} summary="Finished" />
    ),
  },
  { name: 'finished line', render: (run: Run) => <RunFinishedLine run={run} /> },
];

const recentRow = { name: 'recent row', render: (run: Run) => <RecentRunRow run={run} /> };
const activeCard = {
  name: 'active card',
  render: (run: Run) => <ActiveRunCard expanded run={run} />,
};

function show(display: (typeof detailDisplays)[number], run: Run): string {
  set(K.run(run.id), { run, nodes: [] });
  return renderToStaticMarkup(<MemoryRouter>{display.render(run)}</MemoryRouter>);
}

/** The cost sentence as the reader sees it, up to the end of its element. */
const shownCost = (html: string): string | undefined => /Reported cost [^<]*/.exec(html)?.[0];

afterEach(() => invalidate(K.run('run-1')));

/** A run that failed after $1 and was resumed: it runs again, and its stored total is still $1. */
const resumedRun = {
  status: 'running' as const,
  active_phase_started_at: '2026-10-05T10:00:30Z',
  metadata: { total_cost_usd: 1 },
};

/** The same run once it has ended, with the total stored at its end. */
const endedRun = {
  status: 'completed' as const,
  active_phase_started_at: resumedRun.active_phase_started_at,
  completed_at: '2026-10-05T10:01:00Z',
  metadata: { total_cost_usd: 3 },
};

for (const display of detailDisplays) {
  test.each([
    { usage: costReport(3, 'complete'), shown: 'Reported cost $3.00' },
    { usage: costReport(0, 'not_applicable'), shown: 'Reported cost $0.0000' },
    {
      usage: costReport(0.036, 'partial', [{ path: 'review', reason: 'not_reported' }]),
      shown: 'Reported cost $0.036 (may be partial)',
    },
    { usage: costReport(null, 'unknown'), shown: undefined },
  ])(`the ${display.name} of a resumed run that ended says $shown`, ({ usage, shown }) => {
    const html = show(display, toDetailRun(detailRun({ ...endedRun, usage })));
    expect(shownCost(html)).toBe(shown);
    if (shown === undefined) expect(html).not.toContain('$');
  });
}

test('the page of a resumed run that still runs shows what it has cost so far, as not final', () => {
  const usage = costReport(3, 'unknown', [{ reason: 'run_not_ended' }]);
  const run = toDetailRun(detailRun({ ...resumedRun, usage }));
  expect(shownCost(show(detailDisplays[0], run))).toBe('Reported cost $3.00 (not final)');
});

test.each([
  {
    name: 'recent row of a resumed run that ended',
    display: recentRow,
    run: endedRun,
    shown: 'Reported cost $3.00 (may be partial)',
  },
  {
    name: 'active card of a paused run',
    display: activeCard,
    run: { ...resumedRun, status: 'paused' as const },
    shown: 'Reported cost $1.00 (may be partial)',
  },
  {
    name: 'recent row of a resumed run that still runs',
    display: recentRow,
    run: resumedRun,
    shown: undefined,
  },
  {
    name: 'active card of a resumed run that still runs',
    display: activeCard,
    run: resumedRun,
    shown: undefined,
  },
])('the $name says $shown', ({ display, run, shown }) => {
  expect(shownCost(show(display, toListedRun(listedRun(run))))).toBe(shown);
});

test('the result card of a run ended by its own cancel node says the workflow ended it, and why', () => {
  const run = toDetailRun({
    ...detailFixture.run,
    status: 'cancelled',
    outcome: null,
    completed_outcome: null,
    displayed_outcome: null,
    metadata: { cancelled_by_node: { node_id: 'stop', reason: 'nothing to ship' } },
  });
  set(K.run(run.id), { run, nodes: [] });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <ConsoleWorkflowResultCard
        runId={run.id}
        workflowName={run.workflow}
        summary="nothing to ship"
      />
    </MemoryRouter>
  );
  expect(html).toContain('Ended by the workflow');
  expect(html).toContain('nothing to ship');
  expect(html).not.toContain('Workflow cancelled');
});

test.each([...detailDisplays, recentRow])(
  'the $name of a run a signal stopped says Interrupted, never failed',
  ({ render }) => {
    const error = 'Process terminated (SIGINT)';
    const run = toDetailRun({
      ...detailFixture.run,
      status: 'failed',
      outcome: null,
      completed_outcome: null,
      displayed_outcome: null,
      metadata: { stop_reason: { reason: 'process_terminated', signal: 'SIGINT' } },
      terminal_record: {
        ...detailFixture.run.terminal_record!,
        status: 'failed',
        outcome: null,
        error,
        first_failed_node: null,
      },
    });
    set(K.run(run.id), { run, nodes: [] });
    const html = renderToStaticMarkup(<MemoryRouter>{render(run)}</MemoryRouter>);
    expect(html).toContain('Interrupted (SIGINT)');
    expect(html).not.toMatch(/failed/i);
    expect(html).not.toContain('exit 1');
  }
);

test.each([
  { status: 'completed', label: 'Workflow complete:', exitBadge: false },
  { status: 'failed', label: 'Workflow failed:', exitBadge: true },
  { status: 'cancelled', label: 'Workflow cancelled:', exitBadge: false },
] as const)(
  'the result card of an ordinary $status run says "$label"',
  ({ status, label, exitBadge }) => {
    const run = toDetailRun({
      ...detailFixture.run,
      status,
      outcome: null,
      completed_outcome: null,
      displayed_outcome: null,
    });
    set(K.run(run.id), { run, nodes: [] });
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ConsoleWorkflowResultCard runId={run.id} workflowName={run.workflow} summary="" />
      </MemoryRouter>
    );
    expect(html).toContain(label);
    expect(html.includes('exit 1')).toBe(exitBadge);
  }
);
