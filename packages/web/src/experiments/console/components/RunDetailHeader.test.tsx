import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { detailFixture, terminalRecord } from '../primitives/run.test-fixtures';
import { toDetailRun } from '../primitives/run';
import { RunDetailHeader } from './RunDetailHeader';

test('the shared detail header shows succeeded terminal output', () => {
  const run = toDetailRun({
    ...detailFixture.run,
    outcome: 'succeeded',
    completed_outcome: 'succeeded',
    displayed_outcome: 'succeeded',
    terminal_record: terminalRecord(
      {
        availability: 'available',
        node_id: 'result',
        value: { rationale: 'The change is delivered.' },
      },
      'succeeded'
    ),
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunDetailHeader run={run} projectName="Archon" projectId={undefined} />
    </MemoryRouter>
  );
  expect(html).toContain('Completed');
  expect(html).toContain('Outcome: succeeded');
  expect(html).toContain('rationale');
  expect(html).toContain('The change is delivered.');
});

test('the detail header explains live tool attention and offers the end-turn action', () => {
  const raw = {
    ...detailFixture.run,
    status: 'running' as const,
    last_activity_at: new Date().toISOString(),
    metadata: {
      tool_call_attention: [
        {
          streamId: 's',
          nodeId: 'implement',
          provider: 'pi',
          toolCallId: 'tool',
          name: 'bash',
          title: 'bun test [REDACTED]',
          startedAt: new Date(Date.now() - 1800000).toISOString(),
          lastProgressAt: new Date(Date.now() - 1800000).toISOString(),
          raisedAt: new Date().toISOString(),
          thresholdMs: 1800000,
        },
      ],
    },
  };
  const run = toDetailRun(raw);
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunDetailHeader run={run} projectName="Archon" projectId={undefined} />
    </MemoryRouter>
  );
  expect(html).toContain('Running · stalled');
  expect(html).toContain('implement');
  expect(html).toContain('bun test [REDACTED]');
  expect(html).toContain('no progress');
  expect(html).toContain('stalled turns…');
});

test('the detail header names an unreachable owner and stops the live dot', () => {
  const run = toDetailRun({
    ...detailFixture.run,
    status: 'running',
    terminal_record: null,
    owner_observation: 'unreachable',
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunDetailHeader run={run} projectName="Archon" projectId={undefined} />
    </MemoryRouter>
  );
  expect(html).toContain('Running · owner not answering');
  expect(html).toContain('abandon it to release the record');
  expect(html).toContain('since launch');
  expect(html).not.toContain('animate-ping');
});

test('a sub-run that completed links the run that started it', () => {
  const run = toDetailRun({
    ...detailFixture.run,
    codebase_id: 'project-1',
    parent_run_id: '4f035b1e-1111-4111-8111-111111111111',
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunDetailHeader run={run} projectName="Archon" projectId="project-1" />
    </MemoryRouter>
  );
  expect(html).toContain('href="/console/p/project-1/r/4f035b1e-1111-4111-8111-111111111111"');
});
