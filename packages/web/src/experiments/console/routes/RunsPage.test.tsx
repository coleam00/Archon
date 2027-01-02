import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { RUNS_VIEWS, RunsFeed, type RunsView } from '../components/RunsFeed';
import { type Run, toAttentionRun, toListedRun } from '../primitives/run';
import { attentionRun, listedRun } from '../primitives/run.test-fixtures';
import { listRunsNeedingAttention } from '../skills/runs';

const action = toAttentionRun(
  attentionRun({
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
      occurrence: 'p-hold',
      ref: 'action-run:p-hold',
      form: 'message',
      options: [],
    },
  })
);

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
          attentionRun({
            id: action.id,
            workflow_name: action.workflow,
            codebase_id: null,
            status: 'paused',
            started_at: action.startedAt,
            attention: action.attention,
          }),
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

function renderFeed(runs: Run[], expanded: boolean, view: RunsView = 'cards'): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <RunsFeed
        runs={runs}
        waiting={[]}
        refused={[]}
        showProject={false}
        draftProject={null}
        selectedRunId={null}
        recentLabel="Finished recently"
        view={view}
        expanded={expanded}
        notice={null}
        keep={() => undefined}
      />
    </MemoryRouter>
  );
}

test.each([...RUNS_VIEWS])(
  'the page-level details setting expands every active run in the %s view, and compact shows none',
  view => {
    const running = ['first-run', 'second-run'].map(id =>
      toListedRun(
        listedRun({
          id,
          workflow_name: 'implement',
          codebase_id: null,
          status: 'running',
          started_at: '2026-10-12T00:00:00.000Z',
        })
      )
    );
    expect(renderFeed(running, false, view)).not.toContain('>Cancel<');
    const expanded = renderFeed(running, true, view);
    expect(expanded.match(/>Cancel</g)).toHaveLength(2);
    expect(expanded).toContain('title="first-run"');
    expect(expanded).toContain('title="second-run"');
  }
);

test('the cards view caps its width and the rows view does not', () => {
  const running = toListedRun(
    listedRun({
      id: 'only-run',
      workflow_name: 'implement',
      codebase_id: null,
      status: 'running',
      started_at: '2026-10-12T00:00:00.000Z',
    })
  );
  expect(renderFeed([running], false, 'cards')).toContain('max-w-280');
  expect(renderFeed([running], false, 'rows')).not.toContain('max-w-280');
});

test.each([...RUNS_VIEWS])(
  'in the %s view, finished runs list below the active ones with workflow, outcome, duration and end time',
  view => {
    const html = renderFeed(
      [
        toListedRun(
          listedRun({
            id: 'live-run',
            workflow_name: 'implement',
            codebase_id: null,
            status: 'running',
            started_at: '2026-10-12T00:00:00.000Z',
          })
        ),
        toListedRun(
          listedRun({
            id: 'done-run',
            workflow_name: 'review',
            codebase_id: null,
            status: 'completed',
            displayed_outcome: 'succeeded',
            started_at: '2026-10-12T00:00:00.000Z',
            completed_at: '2026-10-12T00:04:12.000Z',
          })
        ),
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
