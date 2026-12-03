import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { toRun } from '../primitives/run';
import { terminalRecord } from '../primitives/run.test-fixtures';
import { RunActionBar } from './RunActionBar';
import { RunDetailHeader } from './RunDetailHeader';

describe('Run continuation UI and lineage', () => {
  test('RunActionBar offers Continue with note alongside Re-run for completed not-ready runs', () => {
    const run = toRun({
      id: 'run-not-ready',
      workflow_name: 'archon-plan',
      codebase_id: 'p1',
      status: 'completed',
      outcome: 'failed',
      completed_outcome: 'failed',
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
    });
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <RunActionBar run={run} />
      </MemoryRouter>
    );
    expect(html).toContain('Continue with note');
    expect(html).toContain('Re-run');
  });

  test('RunDetailHeader renders bidirectional Continued from and Continued by lineage links', () => {
    const run = toRun({
      id: 'run-child-222',
      workflow_name: 'archon-plan',
      codebase_id: 'p1',
      status: 'completed',
      started_at: '2026-11-24T10:10:00Z',
      continued_from_run_id: 'run-parent-111',
      adopted_by: [
        {
          id: 'run-next-333',
          workflow_name: 'archon-plan',
          status: 'running',
          started_at: '2026-11-24T10:20:00Z',
        },
      ],
    });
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

  test('RunDetailHeader does not turn a superseded_from id into adoption lineage', () => {
    const run = toRun({
      id: 'run-child-222',
      workflow_name: 'archon-plan',
      codebase_id: 'p1',
      status: 'completed',
      started_at: '2026-11-24T10:10:00Z',
      adopted_from_run_id: 'run-superseded-111',
      continued_from_run_id: null,
    });
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <RunDetailHeader run={run} projectName="Archon" projectId="p1" />
      </MemoryRouter>
    );
    expect(html).not.toContain('Continued from');
    expect(html).not.toContain('run-superseded-111');
  });

  test('a failed run with no outcome still emphasizes Continue with note', () => {
    const run = toRun({
      id: 'run-failed',
      workflow_name: 'archon-plan',
      codebase_id: 'p1',
      status: 'failed',
      outcome: null,
      completed_outcome: null,
      started_at: '2026-11-24T10:00:00Z',
      completed_at: '2026-11-24T10:08:00Z',
    });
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
