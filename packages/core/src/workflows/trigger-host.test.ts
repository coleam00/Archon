import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { writeEventFiles } from './event-files.test-fixture';
import {
  installHosts,
  installTriggerHost,
  knownDrainedHosts,
  rememberFileHosts,
  type RecordedHostsStore,
} from './trigger-host';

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

/** A store whose queued starts were recorded on `hosts`. */
function queuedOn(...hosts: string[]): RecordedHostsStore {
  return {
    listQueuedStartsOffHosts: async drained =>
      hosts
        .filter(hostId => !drained.includes(hostId))
        .map((hostId, index) => ({
          requestId: `request-${String(index)}`,
          resource: 'pool',
          hostId,
          itemId: null,
          queuedAt: null,
          blockerRunId: null,
        })),
  };
}
const none = queuedOn();

describe('installTriggerHost', () => {
  test('ARCHON_TRIGGER_HOST wins, trimmed, and creates no file', async () => {
    expect(
      await installTriggerHost(none, { ARCHON_TRIGGER_HOST: ' pinned ' }, () => 'machine')
    ).toEqual({
      hostId: 'pinned',
      adoptedHostIds: [],
      fileHostIds: [],
      from: 'ARCHON_TRIGGER_HOST',
    });
    expect(existsSync(path())).toBe(false);
  });

  test('first use takes the one host the trigger files name and adopts the host name', async () => {
    triggerFile('a', 'files-host');
    triggerFile('b', 'files-host');
    const host = await installTriggerHost(none, {}, () => 'Machine.local');
    expect(host).toEqual({
      hostId: 'files-host',
      adoptedHostIds: ['Machine.local'],
      fileHostIds: ['files-host'],
      from: 'trigger-host.json',
    });
    // It is kept when the host name changes.
    expect(await installTriggerHost(none, {}, () => 'machine')).toEqual(host);
    expect(JSON.parse(readFileSync(path(), 'utf8'))).toEqual({
      hostId: 'files-host',
      adoptedHostIds: ['Machine.local'],
      fileHostIds: ['files-host'],
    });
    expect((await installHosts(none)).hostIds).toEqual(['files-host', 'Machine.local']);
  });

  test('first use adopts every spelling of the host name its queued starts were recorded on', async () => {
    // macOS reported the name as `Agents-Mac-Mini.local` when the restart was recorded, and
    // reports the trigger files' spelling now: the old spelling is still adopted, another
    // machine's host is not.
    triggerFile('a', 'agents-mac-mini');
    const store = queuedOn('Agents-Mac-Mini.local', 'agents-mac-mini', 'build-host');
    expect(await installTriggerHost(store, {}, () => 'agents-mac-mini')).toEqual({
      hostId: 'agents-mac-mini',
      adoptedHostIds: ['Agents-Mac-Mini.local'],
      fileHostIds: ['agents-mac-mini'],
      from: 'trigger-host.json',
    });
  });

  test('with no trigger file, or several hosts, first use takes the host name', async () => {
    triggerFile('a', 'one');
    triggerFile('b', 'two');
    expect(await installTriggerHost(none, {}, () => ' machine ')).toEqual({
      hostId: 'machine',
      adoptedHostIds: [],
      fileHostIds: ['one', 'two'],
      from: 'trigger-host.json',
    });
  });

  test('concurrent first uses agree', async () => {
    const [first, second] = await Promise.all([
      installTriggerHost(none, {}, () => 'one'),
      installTriggerHost(none, {}, () => 'two'),
    ]);
    expect(second).toEqual(first);
  });

  test('a file that does not read is refused, never replaced', async () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(path(), '{"hostId": ""}');
    await expect(installTriggerHost(none, {}, () => 'machine')).rejects.toThrow(path());
    expect(readFileSync(path(), 'utf8')).toBe('{"hostId": ""}');
  });
});

const written = () => JSON.parse(readFileSync(path(), 'utf8')) as Record<string, unknown>;

/** An event source's file, observing or not, with one binding file for each of `hosts`. */
const eventBindings = (sourceInstanceId: string, observes: boolean, hosts: unknown[]) =>
  writeEventFiles([
    {
      sourceInstanceId,
      module: 'archon:github',
      config: {},
      ...(observes && { observe: { everySeconds: 60 } }),
      bindings: hosts.map((hostId, index) => ({
        binding: { bindingId: `${sourceInstanceId}-${String(index)}`, hostId },
      })),
    },
  ]);

describe('the hosts the bindings of an observing event source name', () => {
  test('one is drained, also after its binding is removed, until the operator releases it', async () => {
    const files = await eventBindings('forge', true, ['build-host']);
    const install = await installHosts(none);
    expect(install.hostIds).toContain('build-host');
    // It is the binding's host only: the install still records its own starts on its own.
    expect(written()).toMatchObject({ fileHostIds: ['build-host'] });
    expect(written().hostId).not.toBe('build-host');

    rmSync(files['forge-0'] ?? '');
    expect((await installHosts(none)).hostIds).toEqual(install.hostIds);
    writeFileSync(path(), JSON.stringify({ ...written(), fileHostIds: [] }));
    expect((await installHosts(none)).hostIds).not.toContain('build-host');
  });

  test('a binding with a fault still names its host', async () => {
    const files = await eventBindings('forge', true, ['build-host']);
    const file = files['forge-0'] ?? '';
    // Two files with one id: which was meant cannot be known, so both have a fault.
    writeFileSync(join(dirname(file), 'twin.json'), readFileSync(file, 'utf8'));
    expect((await installHosts(none)).hostIds).toContain('build-host');
  });

  test('a host that is blank or no text is skipped, and the file still reads', async () => {
    await eventBindings('forge', true, [' ', 7, undefined, 'build-host']);
    await installHosts(none);
    expect(written().fileHostIds).toEqual(['build-host']);
    expect((await installHosts(none)).hostIds).toContain('build-host');
  });

  test("a source that only takes deliveries adds no host: it may be another machine's", async () => {
    await eventBindings('forge', false, ['build-host']);
    expect((await installHosts(none)).hostIds).not.toContain('build-host');
  });
});

describe('the hosts trigger files have named', () => {
  test('a host stays drained after its last file is removed, until the operator releases it', async () => {
    triggerFile('a', 'here');
    triggerFile('b', 'elsewhere');
    expect((await installHosts(none)).hostIds).toContain('elsewhere');
    rmSync(join(home, 'triggers', 'b.json'));
    expect((await installHosts(none)).hostIds).toContain('elsewhere');
    // The operator releases it by deleting it from the file; no file names it any more.
    writeFileSync(path(), JSON.stringify({ ...written(), fileHostIds: ['here'] }));
    expect((await installHosts(none)).hostIds).not.toContain('elsewhere');
  });

  test('a new host is added once, and an unchanged list is not rewritten', async () => {
    triggerFile('a', 'here');
    await rememberFileHosts(none, {}, () => 'machine');
    triggerFile('b', 'elsewhere');
    await rememberFileHosts(none, {}, () => 'machine');
    expect(written().fileHostIds).toEqual(['here', 'elsewhere']);
    const before = readFileSync(path(), 'utf8');
    writeFileSync(path(), before.trimEnd());
    await rememberFileHosts(none, {}, () => 'machine');
    expect(readFileSync(path(), 'utf8')).toBe(before.trimEnd());
  });

  test('a file an older engine wrote gains the list and keeps a newer engine key', async () => {
    triggerFile('a', 'elsewhere');
    mkdirSync(home, { recursive: true });
    writeFileSync(path(), JSON.stringify({ hostId: 'machine', adoptedHostIds: [], later: 1 }));
    expect((await installHosts(none)).hostIds).toEqual(['machine', 'elsewhere']);
    expect(written()).toEqual({
      hostId: 'machine',
      adoptedHostIds: [],
      later: 1,
      fileHostIds: ['elsewhere'],
    });
  });

  test('under ARCHON_TRIGGER_HOST the file is created to keep the hosts, and the pin still wins', async () => {
    const previous = process.env.ARCHON_TRIGGER_HOST;
    process.env.ARCHON_TRIGGER_HOST = 'pinned';
    try {
      triggerFile('a', 'elsewhere');
      expect((await installHosts(none)).hostIds).toEqual(['pinned', 'elsewhere']);
      expect(written()).toEqual({
        hostId: 'pinned',
        adoptedHostIds: [],
        fileHostIds: ['elsewhere'],
      });
    } finally {
      if (previous === undefined) delete process.env.ARCHON_TRIGGER_HOST;
      else process.env.ARCHON_TRIGGER_HOST = previous;
    }
  });
});

describe('the hosts known while the triggers directory cannot be listed', () => {
  /** A file where the directory belongs. */
  function breakTriggers(): void {
    rmSync(join(home, 'triggers'), { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'triggers'), 'x');
  }

  test('they are the kept ones, marked incomplete, while drains and the record still fail', async () => {
    triggerFile('a', 'here');
    triggerFile('b', 'elsewhere');
    const { hostIds } = await installHosts(none);
    expect(await knownDrainedHosts(none)).toEqual({ hostIds: new Set(hostIds), complete: true });
    const kept = readFileSync(path(), 'utf8');

    breakTriggers();
    expect(await knownDrainedHosts(none)).toEqual({ hostIds: new Set(hostIds), complete: false });
    await expect(installHosts(none)).rejects.toThrow('ENOTDIR');
    await expect(rememberFileHosts(none)).rejects.toThrow('ENOTDIR');
    expect(readFileSync(path(), 'utf8')).toBe(kept);
  });

  test('one trigger file that does not read leaves the list complete', async () => {
    triggerFile('a', 'here');
    writeFileSync(join(home, 'triggers', 'b.json'), '{');
    const { hostIds, failures } = await installHosts(none);
    expect(failures).toHaveLength(1);
    expect(await knownDrainedHosts(none)).toEqual({ hostIds: new Set(hostIds), complete: true });
  });

  test('with no trigger-host.json there are none but the pin, and the file is not created', async () => {
    const previous = process.env.ARCHON_TRIGGER_HOST;
    breakTriggers();
    try {
      delete process.env.ARCHON_TRIGGER_HOST;
      expect(await knownDrainedHosts(none)).toEqual({ hostIds: new Set(), complete: false });
      process.env.ARCHON_TRIGGER_HOST = 'pinned';
      expect(await knownDrainedHosts(none)).toEqual({
        hostIds: new Set(['pinned']),
        complete: false,
      });
      expect(existsSync(path())).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.ARCHON_TRIGGER_HOST;
      else process.env.ARCHON_TRIGGER_HOST = previous;
    }
  });

  test('a trigger-host.json that does not read is still refused', async () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(path(), '{"hostId": ""}');
    await expect(knownDrainedHosts(none)).rejects.toThrow(path());
    breakTriggers();
    await expect(knownDrainedHosts(none)).rejects.toThrow(path());
  });
});
