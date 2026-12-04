import { afterEach, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { RUNS_VIEWS, RunsFeed, type RunsView } from '../components/RunsFeed';
import { RunsPage, filterRuns } from './RunsPage';
import { invalidate, set, subscribeKey } from '../store/cache';
import { K } from '../store/keys';
import { toRun, type Run } from '../primitives/run';
import { listRunsNeedingAttention } from '../skills/runs';

afterEach(() => {
  invalidate('runs');
});

const old = toRun({
  id: 'old-run',
  workflow_name: 'old-review',
  codebase_id: null,
  status: 'paused',
  started_at: '2026-10-01T00:00:00.000Z',
  attention: {
    kind: 'awaiting_response',
    runId: 'old-run',
    respondTo: { runId: 'old-run', nodeId: 'review' },
    message: 'Approve old work',
    occurrence: 'old-pause',
  },
  metadata: { approval: { nodeId: 'review', message: 'Approve old work', pauseId: 'old-pause' } },
});
const action = toRun({
  id: 'action-run',
  workflow_name: 'rotate-key',
  codebase_id: null,
  status: 'paused',
  started_at: '2026-10-12T00:00:00.000Z',
  attention: {
    kind: 'attention',
    runId: 'action-run',
    nodeId: 'hold',
    message: 'Rotate the key, then resume',
    occurrence: 'legacy:hold',
    form: 'message',
    options: [],
  },
});

test('the banner includes an attention wait with Resume and a gate beyond the first 50 runs', () => {
  const runs = Array.from({ length: 50 }, (_, i) =>
    toRun({
      id: `newer-${i}`,
      workflow_name: 'newer',
      codebase_id: null,
      status: 'running',
      started_at: '2026-10-12T00:00:00.000Z',
    })
  );
  set(K.runs('all'), {
    runs,
    total: 52,
    counts: { all: 52, running: 50, paused: 2, failed: 0, cancelled: 0, completed: 0, pending: 0 },
  });
  set(K.runsAttention, { runs: [old, action], degraded: [] });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunsPage />
    </MemoryRouter>
  );
  expect(html).toContain('Needs your input');
  expect(html).toContain('data-pending-run-id="old-run"');
  expect(html).toContain('Approve old work');
  expect(html).toContain('data-pending-run-id="action-run"');
  expect(html).toContain('Rotate the key, then resume');
  expect(html).toContain('Resume');
  expect(html).toContain('Abandon');
});

test('the attention cache refetches on the same runs cue as the feed', async () => {
  let reads = 0;
  let changes = 0;
  const unsubscribe = subscribeKey(
    K.runsAttention,
    () => {
      changes++;
    },
    async () => {
      reads++;
      return { runs: [action], degraded: [] };
    }
  );
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    invalidate('runs');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(reads).toBe(2);
    expect(changes).toBe(2);
  } finally {
    unsubscribe();
  }
});

test('the console attention skill uses the unpaged endpoint and preserves its API projection', async () => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      requests.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      return Response.json({
        degraded: [{ type: 'degraded', reason: 'run_unreadable', runId: 'bad-skill' }],
        runs: [
          {
            id: action.id,
            workflow_name: action.workflow,
            codebase_id: null,
            status: 'paused',
            started_at: action.startedAt,
            attention: action.attention,
          },
        ],
        items: [],
        answerRefusals: {},
      });
    },
    { preconnect: originalFetch.preconnect }
  );
  try {
    const result = await listRunsNeedingAttention();
    expect(result.runs[0]?.attention).toEqual(action.attention);
    expect(result.degraded).toEqual([
      { type: 'degraded', reason: 'run_unreadable', runId: 'bad-skill' },
    ]);
    expect(requests).toEqual(['/api/runs/attention']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('unreadable paused gates appear as repair entries without fabricated actions', () => {
  const repair = toRun({
    id: 'repair-run',
    workflow_name: 'broken-gate',
    codebase_id: null,
    status: 'paused',
    started_at: '2026-10-12T00:00:00.000Z',
    attention: {
      kind: 'unreadable',
      runId: 'repair-run',
      reason: 'malformed_gate',
      detail: 'paused with an approval gate this build cannot read',
    },
  });
  set(K.runsAttention, { runs: [repair], degraded: [] });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunsPage />
    </MemoryRouter>
  );
  expect(html).toContain('data-pending-run-id="repair-run"');
  expect(html).toContain('Repair needed:');
  expect(html).toContain('href="/console/r/repair-run"');
  expect(html).not.toContain('Resume');
  expect(html).not.toContain('Approve');
  expect(html).not.toContain('Reject');
});

test.each([false, true])(
  'degraded advisories preserve valid work without fabricated actions (project: %s)',
  project => {
    const degraded = ['bad-a', 'bad-b'].map(runId => ({
      type: 'degraded' as const,
      reason: 'run_unreadable' as const,
      runId,
    }));
    set(K.runsAttention, { runs: [{ ...action, projectId: 'alpha' }], degraded });
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={[project ? '/p/alpha' : '/']}>
        <Routes>
          <Route path={project ? '/p/:projectId' : '/'} element={<RunsPage />} />
        </Routes>
      </MemoryRouter>
    );
    expect(html.match(/Attention coverage incomplete/g)).toHaveLength(2);
    expect(html.includes('bad-a')).toBe(!project);
    expect(html.includes('bad-b')).toBe(!project);
    // A project's waiting runs live on its Needs you tab, not on its Runs tab.
    expect(html.includes('data-pending-run-id="action-run"')).toBe(!project);
    expect(html.includes('Resume')).toBe(!project);
    expect(html).not.toContain('data-pending-run-id="bad-');
    expect(html).not.toContain('/console/r/bad-');
  }
);

test('the Running tab keeps a run that finished while the page was open, and only that', () => {
  const finished = (id: string, completed_at: string) =>
    toRun({
      id,
      workflow_name: 'quick',
      codebase_id: null,
      status: 'completed',
      started_at: '2026-10-12T00:00:00.000Z',
      completed_at,
    });
  const runs = [
    finished('before-open', '2026-10-12 00:00:05'),
    finished('after-open', '2026-10-12 00:01:05'),
  ];
  const opened = Date.parse('2026-10-12T00:01:00.000Z');
  expect(filterRuns(runs, 'running', '', opened).map(run => run.id)).toEqual(['after-open']);
  expect(filterRuns(runs, 'paused', '', opened)).toEqual([]);
});

test('search finds a run by what its card leads with: item title, item key or input', () => {
  const run = (id: string, extra: Record<string, string>) =>
    toRun({
      id,
      workflow_name: 'build',
      codebase_id: null,
      status: 'running',
      started_at: '2026-10-12T00:00:00.000Z',
      ...extra,
    });
  const runs = [
    run('titled', { item_key: 'issue-3', item_title: '#3 Version history for jellies' }),
    run('keyed', { item_key: 'issue-12' }),
    run('input', { user_message: 'Rotate the staging key' }),
  ];
  const ids = (query: string) => filterRuns(runs, 'all', query, 0).map(r => r.id);
  expect(ids('JELLIES')).toEqual(['titled']);
  expect(ids('issue-12')).toEqual(['keyed']);
  expect(ids('staging key')).toEqual(['input']);
  expect(ids('nothing like this')).toEqual([]);
});

function renderFeed(runs: Run[], expanded: boolean, view: RunsView = 'cards'): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <RunsFeed
        runs={runs}
        showProject={false}
        draftProject={null}
        selectedRunId={null}
        promotedRunIds={new Set()}
        recentLabel="Finished recently"
        view={view}
        expanded={expanded}
        notice={null}
      />
    </MemoryRouter>
  );
}

test.each([...RUNS_VIEWS])(
  'the page-level details setting expands every active run in the %s view, and compact shows none',
  view => {
    const running = ['first-run', 'second-run'].map(id =>
      toRun({
        id,
        workflow_name: 'implement',
        codebase_id: null,
        status: 'running',
        started_at: '2026-10-12T00:00:00.000Z',
      })
    );
    expect(renderFeed(running, false, view)).not.toContain('>Cancel<');
    const expanded = renderFeed(running, true, view);
    expect(expanded.match(/>Cancel</g)).toHaveLength(2);
    expect(expanded).toContain('title="first-run"');
    expect(expanded).toContain('title="second-run"');
  }
);

test('the cards view caps its width and the rows view does not', () => {
  const running = toRun({
    id: 'only-run',
    workflow_name: 'implement',
    codebase_id: null,
    status: 'running',
    started_at: '2026-10-12T00:00:00.000Z',
  });
  expect(renderFeed([running], false, 'cards')).toContain('max-w-280');
  expect(renderFeed([running], false, 'rows')).not.toContain('max-w-280');
});

test('the runs page starts compact and offers one details switch', () => {
  set(K.runs('all'), {
    runs: [
      toRun({
        id: 'only-run',
        workflow_name: 'implement',
        codebase_id: null,
        status: 'running',
        started_at: '2026-10-12T00:00:00.000Z',
      }),
    ],
    total: 1,
    counts: { all: 1, running: 1, paused: 0, failed: 0, cancelled: 0, completed: 0, pending: 0 },
  });
  set(K.runsAttention, { runs: [], degraded: [] });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunsPage />
    </MemoryRouter>
  );
  expect(html.match(/role="switch"/g)).toHaveLength(1);
  expect(html).toContain('aria-checked="false"');
  expect(html).toContain('Show details');
  expect(html).toContain('data-run-id="only-run"');
  expect(html).not.toContain('>Cancel<');
});

test.each([...RUNS_VIEWS])(
  'in the %s view, finished runs list below the active ones with workflow, outcome, duration and end time',
  view => {
    const html = renderFeed(
      [
        toRun({
          id: 'live-run',
          workflow_name: 'implement',
          codebase_id: null,
          status: 'running',
          started_at: '2026-10-12T00:00:00.000Z',
        }),
        toRun({
          id: 'done-run',
          workflow_name: 'review',
          codebase_id: null,
          status: 'completed',
          completed_outcome: 'succeeded',
          started_at: '2026-10-12T00:00:00.000Z',
          completed_at: '2026-10-12T00:04:12.000Z',
        }),
      ],
      false,
      view
    );
    const finished = html.indexOf('Finished recently');
    expect(finished).toBeGreaterThan(html.indexOf('data-run-id="live-run"'));
    expect(html.indexOf('data-run-id="done-run"')).toBeGreaterThan(finished);
    expect(html).toContain('review');
    expect(html).toContain('succeeded');
    expect(html).toContain('04:12');
    expect(html).toContain('title="Ended ');
  }
);
