/**
 * Request-shape tests for startRun: its declared-inputs channel (#2554), and what
 * happens to the conversation it creates when the run route refuses (#5641).
 *
 * The JSON and multipart branches carry the same map two different ways, and the
 * multipart encoding has to agree byte-for-byte with what the run route's multipart
 * branch parses — a disagreement there is invisible until a real run silently starts
 * without its inputs.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { HttpError } from '../lib/http';
import { startRun } from './startRun';

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
let calls: { url: string; init: RequestInit | undefined }[] = [];

function stubFetch(
  runStatus = 200,
  runPayload: object = { accepted: true, status: 'started' }
): void {
  calls = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    calls.push({ url, init });
    const payload = url.includes('/api/conversations')
      ? { conversationId: 'web-test-1' }
      : runPayload;
    return Promise.resolve(
      new Response(JSON.stringify(payload), {
        status: url.includes('/api/conversations') ? 200 : runStatus,
        headers: { 'Content-Type': 'application/json' },
      })
    );
  }) as typeof fetch;
}

/** The run dispatch is the second call; the first creates the conversation. */
function runCall(): (typeof calls)[number] {
  const call = calls.find(c => c.url.includes('/run'));
  if (call === undefined) throw new Error('no run dispatch captured');
  return call;
}

describe('startRun — declared inputs (#2554)', () => {
  beforeEach(() => {
    stubFetch();
    globalThis.window = { location: { origin: 'http://localhost' } } as Window & typeof globalThis;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });

  test('JSON branch carries `inputs` alongside the message', async () => {
    await startRun({
      projectId: 'p1',
      workflow: 'review-block',
      message: 'go',
      inputs: { diff: 'D1', style: 'terse' },
    });

    const body = JSON.parse(String(runCall().init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      conversationId: 'web-test-1',
      message: 'go',
      inputs: { diff: 'D1', style: 'terse' },
    });
  });

  test('JSON branch omits `inputs` entirely when none are supplied', async () => {
    await startRun({ projectId: 'p1', workflow: 'plain', message: 'go' });

    const body = JSON.parse(String(runCall().init?.body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('inputs');
  });

  test('JSON branch omits `inputs` for an empty map rather than sending {}', async () => {
    await startRun({ projectId: 'p1', workflow: 'plain', message: 'go', inputs: {} });

    const body = JSON.parse(String(runCall().init?.body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('inputs');
  });

  test('multipart branch carries `inputs` as one JSON-encoded form field', async () => {
    // A form field can only be a string — this is the encoding the run route's
    // multipart branch JSON.parses back.
    await startRun({
      projectId: 'p1',
      workflow: 'review-block',
      message: 'go',
      files: [new File(['x'], 'a.txt', { type: 'text/plain' })],
      inputs: { diff: 'D1' },
    });

    const form = runCall().init?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(JSON.parse(String(form.get('inputs')))).toEqual({ diff: 'D1' });
    expect(form.get('conversationId')).toBe('web-test-1');
    expect(form.get('message')).toBe('go');
    expect(Array.from(form.keys()).sort()).toEqual([
      'conversationId',
      'files',
      'inputs',
      'message',
    ]);
    expect(form.getAll('files').map(file => (typeof file === 'string' ? file : file.name))).toEqual(
      ['a.txt']
    );
    expect(new Headers(runCall().init?.headers).has('Content-Type')).toBe(false);
  });

  test('multipart branch omits the `inputs` field when none are supplied', async () => {
    await startRun({
      projectId: 'p1',
      workflow: 'plain',
      message: 'go',
      files: [new File(['x'], 'a.txt', { type: 'text/plain' })],
    });

    const form = runCall().init?.body as FormData;
    expect(form.get('inputs')).toBeNull();
  });

  test('JSON branch carries sparse tier and alias bindings', async () => {
    await startRun({
      projectId: 'p1',
      workflow: 'bench',
      message: 'go',
      tiers: { large: 'openai/gpt-5.6' },
      aliases: { '@planner': 'codex/gpt-5.6-sol' },
    });

    const body = JSON.parse(String(runCall().init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      tiers: { large: 'openai/gpt-5.6' },
      aliases: { '@planner': 'codex/gpt-5.6-sol' },
    });
  });

  test('multipart branch JSON-encodes sparse tier and alias bindings', async () => {
    await startRun({
      projectId: 'p1',
      workflow: 'bench',
      message: 'go',
      files: [new File(['x'], 'a.txt', { type: 'text/plain' })],
      tiers: { large: 'openai/gpt-5.6' },
      aliases: { '@planner': 'codex/gpt-5.6-sol' },
    });

    const form = runCall().init?.body as FormData;
    expect(JSON.parse(String(form.get('tiers')))).toEqual({ large: 'openai/gpt-5.6' });
    expect(JSON.parse(String(form.get('aliases')))).toEqual({
      '@planner': 'codex/gpt-5.6-sol',
    });
  });
  test('launch preserves the full server refusal', async () => {
    const message = `Launch refused: ${'credential preflight detail; '.repeat(12)}TAIL-MUST-BE-VISIBLE`;
    stubFetch(409, { error: message });

    const launch = startRun({
      projectId: 'p1',
      workflow: 'review-block',
      message: 'go',
    });

    await expect(launch).rejects.toBeInstanceOf(HttpError);
    await expect(launch).rejects.toMatchObject({
      status: 409,
      path: '/api/workflows/review-block/run',
      bodySnippet: `${JSON.stringify({ error: message }).slice(0, 200)}...`,
      serverError: message,
    });
  });

  test('launch caps a proxy HTML refusal', async () => {
    const html = `<html><body>${'Bad gateway '.repeat(40)}</body></html>`;
    globalThis.fetch = ((input: RequestInfo | URL) =>
      Promise.resolve(
        String(input).includes('/api/conversations')
          ? Response.json({ conversationId: 'web-test-1' })
          : new Response(html, { status: 502 })
      )) as typeof fetch;

    await expect(
      startRun({
        projectId: 'p1',
        workflow: 'review-block',
        message: 'go',
      })
    ).rejects.toMatchObject({
      status: 502,
      bodySnippet: `${html.slice(0, 200)}...`,
      serverError: undefined,
    });
  });
});

describe('startRun — a refused start discards its conversation (#5641)', () => {
  const originalWarn = console.warn;

  beforeEach(() => {
    globalThis.window = { location: { origin: 'http://localhost' } } as Window & typeof globalThis;
    console.warn = () => undefined;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
    console.warn = originalWarn;
  });

  function deleteCalls(): string[] {
    return calls.filter(c => c.init?.method === 'DELETE').map(c => c.url);
  }

  test('a 400 refusal deletes the conversation and rethrows the refusal', async () => {
    stubFetch(400, { error: 'Missing required input: diff' });

    await expect(
      startRun({ projectId: 'p1', workflow: 'review-block', message: 'go' })
    ).rejects.toMatchObject({ status: 400, serverError: 'Missing required input: diff' });
    expect(deleteCalls()).toEqual(['/api/conversations/web-test-1']);
  });

  test('a started run keeps its conversation and returns its id', async () => {
    stubFetch(200, { accepted: true, status: 'started', runId: 'run-1' });

    expect(await startRun({ projectId: 'p1', workflow: 'review-block', message: 'go' })).toEqual({
      runId: 'run-1',
    });
    expect(deleteCalls()).toEqual([]);
  });

  // The dispatch refused before any run existed, so nothing owns the conversation.
  test('a 5xx that names a refusal deletes the conversation', async () => {
    stubFetch(500, {
      error: 'Could not capture the workflow source.',
      refusal: { kind: 'source_unavailable' },
    });

    await expect(
      startRun({ projectId: 'p1', workflow: 'review-block', message: 'go' })
    ).rejects.toMatchObject({ status: 500, serverError: 'Could not capture the workflow source.' });
    expect(deleteCalls()).toEqual(['/api/conversations/web-test-1']);
  });

  test('a 5xx keeps the conversation, since the start may have been accepted', async () => {
    stubFetch(502, { error: 'Bad gateway' });

    await expect(
      startRun({ projectId: 'p1', workflow: 'review-block', message: 'go' })
    ).rejects.toMatchObject({ status: 502 });
    expect(deleteCalls()).toEqual([]);
  });

  test('a failed cleanup still surfaces the original refusal', async () => {
    calls = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (init?.method === 'DELETE') {
        return Promise.resolve(Response.json({ error: 'db down' }, { status: 500 }));
      }
      return Promise.resolve(
        url.includes('/api/conversations')
          ? Response.json({ conversationId: 'web-test-1' })
          : Response.json({ error: 'Missing required input: diff' }, { status: 400 })
      );
    }) as typeof fetch;

    await expect(
      startRun({ projectId: 'p1', workflow: 'review-block', message: 'go' })
    ).rejects.toMatchObject({ status: 400, serverError: 'Missing required input: diff' });
    expect(deleteCalls()).toEqual(['/api/conversations/web-test-1']);
  });
});
