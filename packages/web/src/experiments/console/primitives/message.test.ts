import { describe, test, expect } from 'bun:test';
import { toMessage, isSystemCategory } from './message';

type Raw = Parameters<typeof toMessage>[0];

function raw(over: Partial<Raw> & { id: string }, metadata: Record<string, unknown> = {}): Raw {
  return {
    role: 'assistant',
    content: 'hello',
    created_at: '2026-06-05T10:00:00Z',
    metadata: JSON.stringify(metadata),
    ...over,
  };
}

describe('toMessage — workflowResult', () => {
  test('parses a workflow_result message into category + workflowResult', () => {
    const m = toMessage(
      raw(
        { id: 'm1', content: 'Done — 7/8 nodes.' },
        {
          category: 'workflow_result',
          workflowResult: { workflowName: 'e2e-deterministic', runId: 'run-123' },
        }
      )
    );
    expect(m.category).toBe('workflow_result');
    expect(m.workflowResult).toEqual({ workflowName: 'e2e-deterministic', runId: 'run-123' });
  });

  test('a malformed workflowResult (missing runId) yields null — never half-renders', () => {
    const m = toMessage(
      raw(
        { id: 'm1' },
        {
          category: 'workflow_result',
          workflowResult: { workflowName: 'e2e-deterministic' },
        }
      )
    );
    expect(m.category).toBe('workflow_result');
    expect(m.workflowResult).toBeNull();
  });

  test('an explicit workflowResult: null does not throw — yields null (guard regression)', () => {
    // Regression: the guard must be `!= null`, not `!== undefined`. An explicit
    // JSON null slips past `!== undefined` and then `typeof wr.workflowName` throws.
    const m = toMessage(raw({ id: 'm1' }, { category: 'workflow_result', workflowResult: null }));
    expect(m.category).toBe('workflow_result');
    expect(m.workflowResult).toBeNull();
  });

  test('a non-string workflowName yields null (typeof guard)', () => {
    const m = toMessage(
      raw(
        { id: 'm1' },
        { category: 'workflow_result', workflowResult: { workflowName: 42, runId: 'run-123' } }
      )
    );
    expect(m.workflowResult).toBeNull();
  });

  test('a plain assistant message has null category/dispatch/workflowResult', () => {
    const m = toMessage(raw({ id: 'm1', content: 'hi there' }));
    expect(m.category).toBeNull();
    expect(m.dispatch).toBeNull();
    expect(m.workflowResult).toBeNull();
  });
});

describe('toMessage — malformed metadata', () => {
  test('corrupt metadata JSON degrades to empty (no throw, null category/result)', () => {
    const m = toMessage({
      id: 'm1',
      role: 'assistant',
      content: 'hi',
      metadata: '{ not valid json',
      created_at: '2026-06-05T10:00:00Z',
    });
    expect(m.category).toBeNull();
    expect(m.workflowResult).toBeNull();
    expect(m.content).toBe('hi');
  });
});

describe('toMessage — dispatch (regression)', () => {
  test('still parses workflowDispatch into dispatch', () => {
    const m = toMessage(
      raw(
        { id: 'm1' },
        {
          category: 'workflow_dispatch_status',
          workflowDispatch: { workflowName: 'plan', workerConversationId: 'cli-9' },
        }
      )
    );
    expect(m.dispatch).toEqual({ workflowName: 'plan', workerConversationId: 'cli-9' });
    expect(m.workflowResult).toBeNull();
  });
});

describe('toMessage — files', () => {
  const filesOf = (files: unknown): unknown =>
    toMessage(raw({ id: 'm1', role: 'user' }, { files })).files;

  test('carries the name and size of each stored file', () => {
    expect(
      filesOf([
        { name: 'shot.png', mimeType: 'image/png', size: 2048 },
        { name: 'notes.md', mimeType: 'text/markdown', size: 12 },
      ])
    ).toEqual([
      { name: 'shot.png', size: 2048 },
      { name: 'notes.md', size: 12 },
    ]);
  });

  test('a malformed value yields no files', () => {
    expect(filesOf('shot.png')).toEqual([]);
    expect(filesOf([null, 'shot.png', { name: 'shot.png' }, { name: '', size: 1 }])).toEqual([]);
  });
});

describe('isSystemCategory', () => {
  test('workflow_result is a system category (so ChatStream must branch BEFORE the filter)', () => {
    expect(isSystemCategory('workflow_result')).toBe(true);
    expect(isSystemCategory('workflow_status')).toBe(true);
    expect(isSystemCategory('system_x')).toBe(true);
  });

  test('null and non-prefixed categories are not system', () => {
    expect(isSystemCategory(null)).toBe(false);
    expect(isSystemCategory('tool_call_formatted')).toBe(false);
  });
});

describe('toMessage — tool calls', () => {
  test('keeps how a tool call ended, and drops a status it does not know', () => {
    const m = toMessage(
      raw(
        { id: 'm1' },
        {
          toolCalls: [
            { name: 'Bash', input: {}, output: 'boom', status: 'failed', exitCode: 2 },
            { name: 'Read', input: {}, status: 'exploded' },
            { name: 'Grep', input: {} },
          ],
        }
      )
    );
    expect(m.toolCalls.map(tc => [tc.status, tc.exitCode])).toEqual([
      ['failed', 2],
      [undefined, undefined],
      [undefined, undefined],
    ]);
  });
});
