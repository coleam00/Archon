/** What attention says of the install's event files (`eventSourceReports`), with no plugin loaded. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { writeEventFiles } from './event-files.test-fixture';
import { createEventSet } from './event-set';
import { eventWatcherRecorder } from './event-watchers';
import { eventSourceReports } from './events-read';
import { oldSourcesNotices } from './old-event-sources';
import { wakeLastPassPath, writeWakeLastPass } from './wake-last-pass';

const trackTempRoot = trackTempRoots();
const savedHome = process.env.ARCHON_HOME;
let home: string;
beforeEach(() => {
  home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-events-read-')));
  process.env.ARCHON_HOME = home;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = savedHome;
});

const PLUGIN = `export default ({ bindings }) => ({
  receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
  bindings: bindings.map(({ binding: { bindingId, bad } }) => bad
    ? { bindingId, refused: [{ path: 'binding.bad', message: 'is not allowed' }] }
    : { bindingId, event: 'e', workflow: 'w', cwd: '/p', delivered: true, reads: [], unserved: 'delivered' }),
});\n`;

async function binding(): Promise<string> {
  const module = join(home, 'plugin.ts');
  await writeFile(module, PLUGIN);
  const files = await writeEventFiles([
    { sourceInstanceId: 's', module, config: {}, bindings: [{ binding: { bindingId: 'one' } }] },
  ]);
  return files.one ?? '';
}

test('names a file that does not read, and one only a running watcher found its plugin refuses', async () => {
  const file = await binding();
  expect(await eventSourceReports({})).toEqual([]);

  const good = await readFile(file, 'utf8');
  await writeFile(file, '{');
  expect(await eventSourceReports({})).toMatchObject([
    { file, reason: expect.stringContaining('not JSON'), fix: expect.any(String) },
  ]);

  // Its JSON reads; only the plugin refuses it, so the watcher that loaded it says so.
  const refused = { ...JSON.parse(good), binding: { bindingId: 'one', bad: true } };
  await writeFile(file, JSON.stringify(refused));
  expect(await eventSourceReports({})).toEqual([]);
  const watcher = eventWatcherRecorder('watch', []);
  const set = createEventSet({ host: 'server', bundled: {} });
  await watcher.pass(await set.refresh(), []);
  expect(await eventSourceReports({})).toMatchObject([
    { file, reason: expect.stringContaining('binding.bad: is not allowed') },
  ]);

  // Repaired, the record is of an earlier content; and an ended watcher's no longer counts.
  await writeFile(file, good);
  expect(await eventSourceReports({})).toEqual([]);
  await writeFile(file, JSON.stringify(refused));
  await watcher.stop();
  expect(await eventSourceReports({})).toEqual([]);
});

test('names the move command while the environment, a running watcher or an older one names the old file', async () => {
  const fix = 'archon event move';
  expect(await eventSourceReports({ ARCHON_WEBHOOK_SOURCES: ' ' })).toEqual([]);
  expect(await eventSourceReports({ ARCHON_WEBHOOK_SOURCES: '/srv/a.json' })).toMatchObject([
    { file: '/srv/a.json', fix, reason: expect.stringContaining('ARCHON_WEBHOOK_SOURCES') },
  ]);

  const notices = oldSourcesNotices([{ by: 'argument', path: '/srv/b.json' }]);
  const watcher = eventWatcherRecorder('job', notices);
  await watcher.pass({ sources: [], files: [], faults: [] }, []);
  expect(await eventSourceReports({})).toMatchObject([{ file: '/srv/b.json', fix }]);
  await watcher.stop();

  await mkdir(dirname(wakeLastPassPath()), { recursive: true });
  const at = new Date().toISOString();
  await writeWakeLastPass(wakeLastPassPath(), {
    ...{ at, pid: 1, ok: true, parts: {}, sources: '/srv/c.json' },
  });
  expect(await eventSourceReports({})).toMatchObject([{ file: '/srv/c.json', fix }]);
});
