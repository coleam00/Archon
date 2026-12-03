import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { detailFixture, terminalRecord } from '../primitives/run.test-fixtures';
import { toRun } from '../primitives/run';
import { RunDetailHeader } from './RunDetailHeader';

test('the shared detail header shows succeeded terminal output', () => {
  const run = toRun({
    ...detailFixture.run,
    outcome: 'succeeded',
    completed_outcome: 'succeeded',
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
  const run = toRun({
    ...detailFixture.run,
    status: 'running',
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
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunDetailHeader run={run} projectName="Archon" projectId={undefined} />
    </MemoryRouter>
  );
  expect(html).toContain('recorded activity more recently');
  expect(html).toContain('not in Needs you');
  expect(html).toContain('implement');
  expect(html).toContain('bun test [REDACTED]');
  expect(html).toContain('no progress');
  expect(html).toContain('End stalled turn');
  expect(html).not.toContain('hung');
});

test('the detail header names an unreachable owner and stops the live dot', () => {
  const run = toRun({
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
