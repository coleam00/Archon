// @archon-test-isolated
/**
 * The server as an event watcher, as a process: event files dropped while it runs are used on
 * its next pass. One source takes a signed delivery at an address that did not exist when the
 * server started, and one that observes is read; a source that does not load is named and
 * stops neither.
 */
import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeEventFiles } from '@archon/core/workflows/event-files.test-fixture';
import { eventWatcherStanding, readEventWatchers } from '@archon/core/workflows/event-watchers';
import { trackTempRoots } from '@archon/paths/test-utils';

const trackTempRoot = trackTempRoots();
const KEY = Buffer.from('event-files-serving');

const OBSERVER = `export default ({ bindings }) => ({
  receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
  observe: async () => ({ acceptances: [], labelAcceptances: [], labelFailures: [], unserved: [], failed: [] }),
  bindings: bindings.map(({ binding: { bindingId } }) => ({
    bindingId, event: 'label', workflow: 'w', cwd: '/p', delivered: false,
    reads: [{ kind: 'label', repo: { host: 'forge.test', path: 'acme/app' }, label: 'go' }],
  })),
});\n`;

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

test('a running server uses the event sources dropped into its home, and names the one that does not load', async () => {
  const root = trackTempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-event-serve-'))));
  const home = join(root, 'home');
  mkdirSync(home);
  await writeFile(join(home, 'config.yaml'), 'defaultAssistant: claude\n');
  const server = Bun.spawn(
    [process.execPath, join(import.meta.dir, 'fixtures/setup-shutdown-server.ts'), root],
    {
      cwd: root,
      env: {
        ...process.env,
        ...{ ARCHON_HOME: home, DATABASE_URL: '', ARCHON_TELEMETRY_DISABLED: '1' },
        ...{ HOST: '127.0.0.1', ARCHON_TRIGGER_HOST: 'server-host' },
        // The install still names the old file, which the server must say and not read.
        ARCHON_WEBHOOK_SOURCES: join(root, 'old.json'),
        ORDERS_SECRET: `whsec_${KEY.toString('base64')}`,
      },
      stdout: 'ignore',
      stderr: 'pipe',
    }
  );
  try {
    const portFile = join(root, 'server.port');
    await until(async () => {
      if (server.exitCode !== null) throw new Error(await new Response(server.stderr).text());
      return existsSync(portFile);
    }, 'the server to listen');
    const address = `http://127.0.0.1:${readFileSync(portFile, 'utf8')}/webhooks/sources/orders`;
    const deliver = async (): Promise<number> => {
      const body = '{"order":7}';
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac('sha256', KEY).update(`order-7.${timestamp}.${body}`);
      const response = await fetch(address, {
        method: 'POST',
        body,
        headers: {
          'webhook-id': 'order-7',
          'webhook-timestamp': timestamp,
          'webhook-signature': `v1,${signature.digest('base64')}`,
        },
      });
      return response.status;
    };
    expect(await deliver()).toBe(404);

    const module = join(root, 'observer.ts');
    await writeFile(module, OBSERVER);
    const config = { version: 1, signingSecretEnv: 'ORDERS_SECRET' };
    await writeEventFiles(
      [
        // Written first, so it is there when the others are used.
        {
          sourceInstanceId: 'unset',
          module: 'archon:standard-webhooks',
          config: { ...config, signingSecretEnv: 'NOT_SET_HERE' },
        },
        {
          sourceInstanceId: 'forge',
          module,
          config: {},
          observe: { everySeconds: 600 },
          bindings: [{ binding: { bindingId: 'go' } }],
        },
        { sourceInstanceId: 'orders', module: 'archon:standard-webhooks', config },
      ],
      join(home, 'events')
    );
    await until(async () => (await deliver()) === 200, 'the added source to take a delivery');

    const record = async () => (await readEventWatchers(join(home, 'event-watchers')))[0]?.watcher;
    await until(async () => (await record())?.bindings.length === 1, 'the added source to be read');
    const watcher = await record();
    expect(watcher).toMatchObject({
      ...{ kind: 'server', pid: server.pid },
      notices: [{ file: join(root, 'old.json'), fix: 'archon event move' }],
    });
    expect(watcher?.bindings).toMatchObject([{ sourceInstanceId: 'forge', bindingId: 'go' }]);
    const faults = watcher?.files.flatMap(({ fault }) => (fault ? [fault.reason] : [])) ?? [];
    expect(faults).toHaveLength(1);
    expect(faults[0]).toContain('unset.json');
    expect(faults[0]).toContain('NOT_SET_HERE');

    server.kill('SIGTERM');
    await server.exited;
    const ended = await record();
    // Windows ends a process on SIGTERM without running its handler, so nothing records a clean
    // stop there: that the process is gone is what tells a reader.
    if (process.platform !== 'win32') expect(ended?.stoppedAt).toEqual(expect.any(String));
    expect(ended && eventWatcherStanding(ended)).toBe('ended');
  } finally {
    server.kill('SIGKILL');
    await server.exited;
  }
}, 60_000);
