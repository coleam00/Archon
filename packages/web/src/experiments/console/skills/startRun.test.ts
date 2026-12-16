/**
 * Request-shape tests for startRun: it starts a run through `runStart`, carries the declared
 * inputs (#2554) and model rebindings in their own fields, and answers with the run it started.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { startRun } from './startRun';

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
let calls: { url: string; init: RequestInit | undefined }[] = [];

function stubFetch(runId: string | null = 'run-1'): void {
  calls = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: typeof input === 'string' ? input : input.toString(), init });
    return Promise.resolve(
      new Response(
        JSON.stringify({ receiptId: 'r1', workflowName: 'w', status: 'admitted', runId }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
  }) as typeof fetch;
}

function body(): Record<string, unknown> {
  return JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
}

describe('startRun', () => {
  beforeEach(() => {
    stubFetch();
    globalThis.window = { location: { origin: 'http://localhost' } } as Window & typeof globalThis;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });

  test('posts one start to /api/run/start and answers with its run', async () => {
    const runId = await startRun({
      projectId: 'p1',
      workflow: 'review-block',
      message: 'go',
      inputs: { diff: 'D1' },
      model: { large: 'openai/gpt-5.6', '@planner': 'codex/gpt-5.6-sol' },
      adoptRunId: 'abc123',
    });
    expect(runId).toBe('run-1');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/run/start');
    expect(calls[0]?.init?.method?.toUpperCase()).toBe('POST');
    expect(body()).toEqual({
      workflow: 'review-block',
      project: 'p1',
      message: 'go',
      inputs: { diff: 'D1' },
      model: { large: 'openai/gpt-5.6', '@planner': 'codex/gpt-5.6-sol' },
      adopt: 'abc123',
    });
  });

  test('leaves out empty maps and an empty adoption', async () => {
    await startRun({ projectId: 'p1', workflow: 'plain', message: '', inputs: {}, model: {} });
    expect(body()).toEqual({ workflow: 'plain', project: 'p1', message: '' });
  });

  test('a start still waiting for its host answers null', async () => {
    stubFetch(null);
    expect(await startRun({ projectId: 'p1', workflow: 'plain', message: '' })).toBeNull();
  });
});
