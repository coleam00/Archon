import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { toRun } from '../primitives/run';
import { RunAttention } from './RunAttention';

test('a parent waiting on sub-runs links each one and offers no answer of its own', () => {
  const run = toRun({
    id: 'parent',
    workflow_name: 'parent',
    codebase_id: null,
    status: 'paused',
    started_at: '2026-10-05T10:00:00Z',
    attention: {
      kind: 'blocked_on_children',
      runId: 'parent',
      nodeId: 'fan',
      childRunIds: ['child-paused', 'child-running'],
    },
    metadata: {
      wait: {
        owner: 'node',
        nodeId: 'fan',
        kind: 'children',
        pauseId: 'children-1',
        waitingSince: '2026-10-05T10:01:00Z',
        childRunIds: ['child-paused', 'child-running'],
      },
    },
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunAttention run={run} />
    </MemoryRouter>
  );
  expect(html).toContain('href="/console/r/child-paused"');
  expect(html).toContain('href="/console/r/child-running"');
  expect(html).toContain('continues by itself when its sub-runs finish');
  expect(html).not.toContain('<input');
  expect(html).not.toContain('<textarea');
  expect(html).not.toMatch(/approve|reject|respond|--ref/i);
});
