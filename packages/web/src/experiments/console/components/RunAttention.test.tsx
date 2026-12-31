import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { toAttentionRun } from '../primitives/run';
import { attentionRun } from '../primitives/run.test-fixtures';
import { RunAttention } from './RunAttention';

test('a parent waiting on sub-runs links each one and offers Cancel, but no answer of its own', () => {
  const run = toAttentionRun(
    attentionRun({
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
    })
  );
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunAttention run={run} />
    </MemoryRouter>
  );
  expect(html).toContain('href="/console/r/child-paused"');
  expect(html).toContain('href="/console/r/child-running"');
  expect(html).toContain('continues by itself when its sub-runs finish');
  expect(html).toContain('>Cancel<');
  expect(html).not.toContain('>Abandon<');
  expect(html).not.toContain('<input');
  expect(html).not.toContain('<textarea');
  expect(html).not.toMatch(/approve|reject|respond|--ref/i);
});

test('a run paused at a question offers its answers, Cancel and Abandon', () => {
  const run = toAttentionRun(
    attentionRun({
      id: 'asking',
      workflow_name: 'ship',
      codebase_id: null,
      status: 'paused',
      started_at: '2026-10-05T10:00:00Z',
      attention: {
        kind: 'attention',
        runId: 'asking',
        nodeId: 'gate',
        message: 'Ship it?',
        occurrence: 'p1',
        ref: 'asking:p1',
        form: 'approval',
        options: [{ id: 'approve' }, { id: 'reject' }],
      },
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'gate',
          kind: 'attention',
          form: 'approval',
          pauseId: 'p1',
          waitingSince: '2026-10-05T10:01:00Z',
          message: 'Ship it?',
        },
      },
    })
  );
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunAttention run={run} />
    </MemoryRouter>
  );
  expect(html).toContain('Ship it?');
  expect(html).toContain('approve');
  expect(html).toContain('>Cancel<');
  expect(html).toContain('>Abandon<');
});
