import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { installHosts, installTriggerHost } from './trigger-host';

const track = trackTempRoots();
const previousHome = process.env.ARCHON_HOME;
let home: string;

beforeEach(() => {
  home = join(track(mkdtempSync(join(tmpdir(), 'archon-trigger-host-'))), 'home');
  process.env.ARCHON_HOME = home;
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = previousHome;
});

/** A trigger file in the home naming `hostId`. */
function triggerFile(name: string, hostId: string): void {
  mkdirSync(join(home, 'triggers'), { recursive: true });
  writeFileSync(
    join(home, 'triggers', `${name}.json`),
    JSON.stringify({
      version: 1,
      sourceInstanceId: name,
      binding: {
        bindingId: name,
        bindingRevision: null,
        hostId,
        runAsUserId: 'user',
        resource: 'pool',
        overlap: 'queue',
        launch: { cwd: home, workflowName: 'w', inputs: {}, isolation: { kind: 'in-place' } },
      },
    })
  );
}

const path = () => join(home, 'trigger-host.json');

describe('installTriggerHost', () => {
  test('ARCHON_TRIGGER_HOST wins, trimmed, and creates no file', async () => {
    expect(await installTriggerHost({ ARCHON_TRIGGER_HOST: ' pinned ' }, () => 'machine')).toEqual({
      hostId: 'pinned',
      adoptedHostIds: [],
      from: 'ARCHON_TRIGGER_HOST',
    });
    expect(existsSync(path())).toBe(false);
  });

  test('first use takes the one host the trigger files name and adopts the host name', async () => {
    triggerFile('a', 'files-host');
    triggerFile('b', 'files-host');
    const host = await installTriggerHost({}, () => 'Machine.local');
    expect(host).toEqual({
      hostId: 'files-host',
      adoptedHostIds: ['Machine.local'],
      from: 'trigger-host.json',
    });
    // It is kept when the host name changes.
    expect(await installTriggerHost({}, () => 'machine')).toEqual(host);
    expect(JSON.parse(readFileSync(path(), 'utf8'))).toEqual({
      hostId: 'files-host',
      adoptedHostIds: ['Machine.local'],
    });
    expect((await installHosts()).hostIds).toEqual(['files-host', 'Machine.local']);
  });

  test('with no trigger file, or several hosts, first use takes the host name', async () => {
    triggerFile('a', 'one');
    triggerFile('b', 'two');
    expect(await installTriggerHost({}, () => ' machine ')).toEqual({
      hostId: 'machine',
      adoptedHostIds: [],
      from: 'trigger-host.json',
    });
  });

  test('concurrent first uses agree', async () => {
    const [first, second] = await Promise.all([
      installTriggerHost({}, () => 'one'),
      installTriggerHost({}, () => 'two'),
    ]);
    expect(second).toEqual(first);
  });

  test('a file that does not read is refused, never replaced', async () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(path(), '{"hostId": ""}');
    await expect(installTriggerHost({}, () => 'machine')).rejects.toThrow(path());
    expect(readFileSync(path(), 'utf8')).toBe('{"hostId": ""}');
  });
});
