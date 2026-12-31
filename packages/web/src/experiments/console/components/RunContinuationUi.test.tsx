import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { toDetailRun } from '../primitives/run';
import { terminalRecord, detailRun } from '../primitives/run.test-fixtures';
import { RunActionBar } from './RunActionBar';
import { RunDetailHeader } from './RunDetailHeader';

describe('Run continuation UI and lineage', () => {
  test('RunActionBar offers Continue with note alongside Re-run for completed not-ready runs', () => {
    const run = toDetailRun(
      detailRun({
        id: 'run-not-ready',
        workflow_name: 'archon-plan',
        codebase_id: 'p1',
        status: 'completed',
        outcome: 'failed',
        completed_outcome: 'failed',
        displayed_outcome: 'failed',
        started_at: '2026-11-24T10:00:00Z',
        completed_at: '2026-11-24T10:08:00Z',
        terminal_record: terminalRecord({
          availability: 'available',
          node_id: 'plan',
          value: {
            ready: false,
            summary: 'Needs product decision',
            open_questions: ['Question 1'],
          },
        }),
      })
    );
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <RunActionBar run={run} />
      </MemoryRouter>
    );
    expect(html).toContain('Continue with note');
    expect(html).toContain('Re-run');
  });

  test('RunDetailHeader renders bidirectional Continued from and Continued by lineage links', () => {
    const run = toDetailRun(
      detailRun({
        id: 'run-child-222',
        workflow_name: 'archon-plan',
        codebase_id: 'p1',
        status: 'completed',
        started_at: '2026-11-24T10:10:00Z',
        continued_from_run_id: 'run-parent-111',
        adopted_by: ['run-next-333'],
      })
    );
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <RunDetailHeader run={run} projectName="Archon" projectId="p1" />
      </MemoryRouter>
    );
    expect(html).toContain('Continued from');
    expect(html).toContain('/console/p/p1/r/run-parent-111');
    expect(html).toContain('Continued by');
    expect(html).toContain('/console/p/p1/r/run-next-333');
  });

  test('RunDetailHeader renders no lineage for a run the server linked to neither side', () => {
    const run = toDetailRun(
      detailRun({
        id: 'run-child-222',
        workflow_name: 'archon-plan',
        codebase_id: 'p1',
        status: 'completed',
        started_at: '2026-11-24T10:10:00Z',
        continued_from_run_id: null,
        adopted_by: [],
      })
    );
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <RunDetailHeader run={run} projectName="Archon" projectId="p1" />
      </MemoryRouter>
    );
    expect(html).not.toContain('Continued from');
    expect(html).not.toContain('Continued by');
  });

  test('a failed run with no outcome still emphasizes Continue with note', () => {
    const run = toDetailRun(
      detailRun({
        id: 'run-failed',
        workflow_name: 'archon-plan',
        codebase_id: 'p1',
        status: 'failed',
        outcome: null,
        completed_outcome: null,
        displayed_outcome: null,
        started_at: '2026-11-24T10:00:00Z',
        completed_at: '2026-11-24T10:08:00Z',
      })
    );
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <RunActionBar run={run} />
      </MemoryRouter>
    );
    expect(html).toContain('Continue with note');
    const continueButton = html.match(/<button[^>]*>Continue with note<\/button>/)?.[0] ?? '';
    expect(continueButton).toContain('brand-bar');
  });
});
