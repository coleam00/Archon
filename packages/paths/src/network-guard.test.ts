import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { takeNetworkViolations } from './network-guard';
import { removeTempTree } from './test-utils';

// Each case runs a fixture in its own process: the subject is what a test run and its
// children do when a request leaves the machine, which this process cannot also be.
const root = mkdtempSync(join(tmpdir(), 'network-guard-test-'));
afterAll(() => removeTempTree(root));

const REMOTE = 'https://example.invalid/';
const GUARD = 'Test network guard (ARCHON_TEST_NETWORK) refused';

async function bunTest(body: string): Promise<{ exitCode: number; output: string }> {
  const fixture = join(root, `case-${String(Math.random()).slice(2)}.test.ts`);
  writeFileSync(
    fixture,
    `import { expect, test } from 'bun:test';
     import { allowNetwork } from ${JSON.stringify(resolve(import.meta.dir, 'test-utils.ts'))};
     ${body}`
  );
  const child = Bun.spawn([process.execPath, 'test', fixture], {
    cwd: resolve(import.meta.dir, '..'),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, output: stdout + stderr };
}

test('a refused request fails the test even when the code under test swallows it', async () => {
  const { exitCode, output } = await bunTest(
    `test('swallows', async () => { await fetch(${JSON.stringify(REMOTE)}).catch(() => {}); });`
  );
  expect(exitCode).toBe(1);
  expect(output).toContain('network request(s) the test network guard refused');
  expect(output).toContain(`- GET ${REMOTE}`);
});

test('loopback is allowed, and a file that calls allowNetwork reaches the network', async () => {
  const { exitCode, output } = await bunTest(
    `allowNetwork();
     test('loopback and opt-in', async () => {
       const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') });
       expect(await (await fetch(server.url)).text()).toBe('ok');
       server.stop(true);
       // DNS refuses the reserved name: the request got past the guard.
       const error = await fetch(${JSON.stringify(REMOTE)}).then(() => undefined, (e: Error) => e);
       expect(String(error)).not.toContain('Test network guard');
     });`
  );
  expect(output).not.toContain(GUARD);
  expect(exitCode).toBe(0);
});

test('a Bun child of a test run is guarded too, and its request throws at once', async () => {
  const child = Bun.spawn(
    [process.execPath, '-e', `require('node:https').request(${JSON.stringify(REMOTE)})`],
    { stdout: 'pipe', stderr: 'pipe' }
  );
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(exitCode).not.toBe(0);
  expect(stderr).toContain(`${GUARD} https.request example.invalid`);
});

test('every spelling of loopback is allowed, and a TLS host given in options is checked', () => {
  const net = require('node:net') as typeof import('node:net');
  const tls = require('node:tls') as typeof import('node:tls');
  for (const host of [
    '::1',
    '0:0:0:0:0:0:0:1',
    '[::1]',
    '127.0.0.2',
    '::ffff:127.0.0.1',
    'localhost',
  ]) {
    // Nothing listens on port 1: the socket fails later, the guard does not throw now.
    const socket = net.connect({ host, port: 1 });
    socket.on('error', () => {});
    socket.destroy();
  }
  expect(() => net.connect({ host: '::2', port: 1 })).toThrow('Test network guard');
  expect(() => tls.connect(443, undefined, { host: 'example.invalid' })).toThrow(
    'Test network guard'
  );
  expect(takeNetworkViolations()).toEqual(['net.connect ::2:1', 'tls.connect example.invalid:443']);
});
