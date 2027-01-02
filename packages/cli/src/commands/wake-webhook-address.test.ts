/** The watcher's webhook address on a real socket: what it takes, what it refuses and how cheaply. */
import { afterEach, expect, test } from 'bun:test';
import { connect, type Socket } from 'node:net';
import type { SourceDeliveries } from '@archon/core/workflows/source-deliveries';
import {
  createWebhookAddress,
  type WebhookAddress,
  webhookAddressConfig,
} from './wake-webhook-address';

const KEY = 'k'.repeat(32);
const PATH = `/webhooks/${KEY}/github`;
const SIGNED = { 'x-signature': 'good' };
const open: WebhookAddress[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(open.splice(0).map(address => address.stop()));
});

/** An address whose source `github` knows a delivery by its `x-signature`. */
function listen({ ring, timeoutMs }: { ring?: SourceDeliveries['ring']; timeoutMs?: number } = {}) {
  const rung: string[] = [];
  const address = createWebhookAddress(
    { hostname: '127.0.0.1', port: 0, key: KEY },
    {
      ring:
        ring ??
        (async (source, { headers, body }) => {
          if (source !== 'github' || headers['x-signature'] !== 'good') return 'refused';
          rung.push(body);
          return 'rung';
        }),
    },
    timeoutMs
  );
  open.push(address);
  address.ensure();
  const { url = '' } = address.state();
  return { url, rung };
}

/** Sends `head` and `body` as they are, and resolves to all that comes back. */
function raw(url: string, request: string): { sent: Promise<void>; answer: Promise<string> } {
  const sent = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<string>();
  let text = '';
  const socket = connect(Number(new URL(url).port), '127.0.0.1', () =>
    socket.write(request, () => sent.resolve())
  );
  sockets.push(socket);
  socket.on('data', data => (text += data.toString()));
  socket.on('error', () => answer.resolve(text));
  socket.on('close', () => answer.resolve(text));
  return { sent: sent.promise, answer: answer.promise };
}
const stalled = (path: string): string =>
  `POST ${path} HTTP/1.1\r\nhost: a\r\nx-signature: good\r\ncontent-length: 50\r\n\r\n{`;

test('takes a signed delivery, and gives every other request one and the same answer', async () => {
  const { url, rung } = listen();
  const post = (path: string, init: RequestInit = {}) =>
    fetch(`${url}${path}`, { method: 'POST', headers: SIGNED, body: '{}', ...init });
  expect((await post(PATH)).status).toBe(200);

  const tooLarge = new Uint8Array(2 * 1024 * 1024 + 1);
  const refused = {
    'the root': post('/'),
    'the API': post('/api/health'),
    'the API, read': post('/api/health', { method: 'GET', body: undefined }),
    'the MCP address': post('/mcp'),
    "archon serve's own path": post('/webhooks/sources/github'),
    'a read of the path': post(PATH, { method: 'GET', body: undefined }),
    'a longer path': post(`${PATH}/more`),
    'no source': post(`/webhooks/${KEY}`),
    'another key': post(`/webhooks/${'x'.repeat(32)}/github`),
    'an unknown source': post(`/webhooks/${KEY}/other`),
    'no signature': post(PATH, { headers: {} }),
    'bytes that are not UTF-8': post(PATH, { body: new Uint8Array([0xff]) }),
    'a declared size over the limit': post(PATH, { body: tooLarge }),
  };
  const answers = await Promise.all(
    Object.entries(refused).map(async ([what, response]) => {
      const { status, headers } = await response;
      return [what, status, headers.get('connection'), await (await response).text()];
    })
  );
  expect(answers).toEqual(Object.keys(refused).map(what => [what, 404, 'close', 'Not found']));
  expect(rung).toEqual(['{}']);
});

test('a delivery as large as GitHub makes one for a label is taken', async () => {
  const { url, rung } = listen();
  // GitHub's longest issue text, each character as many bytes as UTF-8 has.
  const body = JSON.stringify({
    action: 'labeled',
    issue: { number: 5, state: 'open', body: '\u{1F4E6}'.repeat(65_535) },
    label: { id: 1, name: 'archon' },
  });
  const response = await fetch(`${url}${PATH}`, { method: 'POST', headers: SIGNED, body });
  expect(response.status).toBe(200);
  expect(rung).toEqual([body]);
});

// Past a test's own deadline, so an answer before it cannot come from the body's time limit.
const NEVER_MS = 60_000;

test('a request without the key is refused before any of its body arrives', async () => {
  const { url } = listen({ timeoutMs: NEVER_MS });
  const headers = stalled('/webhooks/guess/github').slice(0, -1);
  expect(await raw(url, headers).answer).toStartWith('HTTP/1.1 404');
}, 2_500);

test('a body of unknown size is refused at the byte over the limit, while it still arrives', async () => {
  const { url, rung } = listen({ timeoutMs: NEVER_MS });
  const size = 2 * 1024 * 1024 + 1;
  // One chunk and no last one, so the request never ends by itself.
  const { answer } = raw(
    url,
    `POST ${PATH} HTTP/1.1\r\nhost: a\r\nx-signature: good\r\ntransfer-encoding: chunked\r\n\r\n${size.toString(16)}\r\n${'a'.repeat(size)}\r\n`
  );
  expect(await answer).toStartWith('HTTP/1.1 404');
  expect(rung).toEqual([]);
}, 2_500);

test('a host no URL can hold gets the same refusal, before its body arrives', async () => {
  const { url } = listen();
  const answer = await raw(url, stalled(PATH).replace('host: a', 'host: [')).answer;
  expect(answer).toStartWith('HTTP/1.1 404');
  expect(answer).toEndWith('Not found');
});

test('a body that stalls is refused once its time is up', async () => {
  const { url, rung } = listen({ timeoutMs: 100 });
  const answer = await raw(url, stalled(PATH)).answer;
  expect(answer).toStartWith('HTTP/1.1 404');
  expect(answer).toEndWith('Not found');
  expect(rung).toEqual([]);
});

test('a flood from the same address as GitHub does not keep a signed delivery out', async () => {
  // Only the flood itself can free a place.
  const { url, rung } = listen({ timeoutMs: NEVER_MS });
  const first = raw(url, stalled(PATH));
  await first.sent;
  // In groups, since the system refuses more new connections at once than its queue holds.
  for (let group = 0; group < 4; group++)
    await Promise.all(Array.from({ length: 20 }, () => raw(url, stalled(PATH)).sent));
  const unsigned = Array.from({ length: 40 }, async () => {
    const response = await fetch(`${url}/webhooks/guess/github`, { method: 'POST', body: '{}' });
    return response.status;
  });
  const delivery = await fetch(`${url}${PATH}`, {
    method: 'POST',
    headers: SIGNED,
    body: '{"a":1}',
  });
  expect(delivery.status).toBe(200);
  expect(rung).toEqual(['{"a":1}']);
  // The oldest body made room.
  expect(await first.answer).toStartWith('HTTP/1.1 404');
  expect(new Set(await Promise.all(unsigned))).toEqual(new Set([404]));
});

test('a verified delivery that is not JSON, or whose bell is not stored, shows as failed', async () => {
  const answers = async (ring: SourceDeliveries['ring']) =>
    (await fetch(`${listen({ ring }).url}${PATH}`, { method: 'POST', body: 'payload=x' })).status;
  expect(await answers(async () => 'malformed')).toBe(400);
  expect(
    await answers(async () => {
      throw new Error('the store is away');
    })
  ).toBe(500);
});

test('a port that is taken is named, and listened on once it is free', async () => {
  const holder = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = holder.port ?? 0;
  const address = createWebhookAddress(
    { hostname: '127.0.0.1', port, key: KEY },
    { ring: async () => 'rung' }
  );
  open.push(address);
  address.ensure();
  expect(address.state().problem?.reason).toContain(String(port));
  await holder.stop(true);
  address.ensure();
  expect(address.state()).toEqual({ url: `http://127.0.0.1:${String(port)}` });
});

test('is off unless its port is set, needs a key, and listens on this machine unless told otherwise', () => {
  const on = { ARCHON_WEBHOOK_PORT: '3091', ARCHON_WEBHOOK_KEY: KEY };
  // The server's own address says nothing about this one.
  expect(webhookAddressConfig({ HOST: '0.0.0.0', ARCHON_WEBHOOK_KEY: KEY })).toBeUndefined();
  expect(webhookAddressConfig({ ...on, HOST: '0.0.0.0' })).toEqual({
    ...{ hostname: '127.0.0.1', port: 3091, key: KEY },
  });
  expect(webhookAddressConfig({ ...on, ARCHON_WEBHOOK_HOST: '0.0.0.0' })).toMatchObject({
    hostname: '0.0.0.0',
  });
  for (const wrong of [
    { ARCHON_WEBHOOK_KEY: '' },
    { ARCHON_WEBHOOK_KEY: 'short' },
    { ARCHON_WEBHOOK_KEY: `${KEY}/` },
    { ARCHON_WEBHOOK_PORT: '99999' },
  ]) {
    const config = webhookAddressConfig({ ...on, ...wrong });
    expect(config).toEqual({ problem: expect.any(Object) });
  }
});
