// @archon-test-isolated
/**
 * What an outgoing webhook may connect to. Nothing here contacts a public address: a refusal is
 * seen by the connection a local listener does not get. The network guard is off for the test
 * that gives a name its own lookup, which the guard cannot know leads to this machine.
 */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import dns from 'node:dns';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import { nodeWebhookSender } from '@modelcontextprotocol/server/ext/events/node';
import { allowNetwork } from '@archon/paths/test-utils';
import { sendOutgoingWebhook } from './outgoing-webhook';

allowNetwork();

let connections = 0;
const listener = net.createServer(socket => {
  connections += 1;
  socket.on('error', () => undefined);
  socket.destroy();
});
let port = 0;
beforeAll(async () => {
  await new Promise<void>(done => listener.listen(0, '127.0.0.1', done));
  port = (listener.address() as AddressInfo).port;
});
afterAll(() => {
  listener.close();
});
afterEach(() => {
  connections = 0;
});

const request = (url: string) => ({
  url,
  headers: {},
  body: '{}',
  // What a caller must not be able to ask for: it would lift every rule below.
  trusted: true,
  signal: new AbortController().signal,
});
const REFUSED = { error: 'connection_refused' as const };

/** Have every name resolve to these IPv4 addresses, one answer per lookup. */
function resolvingTo(...answers: string[][]) {
  const resolve4 = spyOn(dns.promises.Resolver.prototype, 'resolve4');
  for (const answer of answers) resolve4.mockResolvedValueOnce(answer as never);
  const resolve6 = spyOn(dns.promises.Resolver.prototype, 'resolve6').mockRejectedValue(
    new Error('no AAAA record')
  );
  return {
    lookups: () => resolve4.mock.calls.length,
    restore: () => {
      resolve4.mockRestore();
      resolve6.mockRestore();
    },
  };
}

test('http and a private address are refused without a connection, even marked as trusted', async () => {
  for (const url of [
    `http://127.0.0.1:${String(port)}/`,
    `https://127.0.0.1:${String(port)}/`,
    `https://[::1]:${String(port)}/`,
  ])
    expect(await sendOutgoingWebhook(request(url))).toEqual(REFUSED);
  expect(connections).toBe(0);
});

test('a name is checked at every send: refused with any private address, also after a public one', async () => {
  const names = resolvingTo(['93.184.216.34', '127.0.0.1'], ['93.184.216.34'], ['127.0.0.1']);
  const url = `https://callback.example:${String(port)}/`;
  const pinned: unknown[] = [];
  // Stands in for the connection to the public address, which no test makes, and asks the
  // lookup it was given where that connection would go.
  const connect = spyOn(https, 'request').mockImplementation(((
    _url: unknown,
    options: https.RequestOptions
  ) => {
    options.lookup?.('callback.example', { all: true }, (_err, found) => pinned.push(found));
    throw new Error('a connection was allowed');
  }) as never);
  try {
    expect(await sendOutgoingWebhook(request(url))).toEqual(REFUSED);
    expect(connect).not.toHaveBeenCalled();
    await sendOutgoingWebhook(request(url));
    expect(connect).toHaveBeenCalledTimes(1);
    expect(await sendOutgoingWebhook(request(url))).toEqual(REFUSED);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(names.lookups()).toBe(3);
    expect(pinned).toEqual([[{ address: '93.184.216.34', family: 4 }]]);
  } finally {
    connect.mockRestore();
    names.restore();
  }
});

test('Bun connects where the lookup given to https.request says, which the address check relies on', async () => {
  await new Promise<void>(done => {
    const outgoing = https.request(
      `https://callback.invalid:${String(port)}/`,
      {
        method: 'POST',
        agent: false,
        lookup: (_name, options, callback) => {
          if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
          else callback(null, '127.0.0.1', 4);
        },
      },
      () => undefined
    );
    outgoing.on('error', () => {
      done();
    });
    outgoing.end('{}');
  });
  expect(connections).toBe(1);
});

test('a redirect is the answer and is not followed', async () => {
  const redirecting = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
      new Response(null, {
        status: 307,
        headers: { location: `http://127.0.0.1:${String(port)}/` },
      }),
  });
  try {
    // The SDK's own sender: only `trusted` lets a test reach a listener on this machine.
    expect(await nodeWebhookSender()(request(redirecting.url.href))).toMatchObject({ status: 307 });
    expect(connections).toBe(0);
  } finally {
    await redirecting.stop(true);
  }
});
