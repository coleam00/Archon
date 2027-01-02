/**
 * The set a process runs from the owned event files: what an edit, a broken file, a removal and
 * a fresh start do to it, and that no file's fault reaches another file.
 */
import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { writeEventFiles } from './event-files.test-fixture';
import { createEventSet, type EventSetSnapshot } from './event-set';

const trackTempRoot = trackTempRoots();

/** Refuses a binding with `bad`, by field; describes the rest by their settings. */
const PLUGIN = `export default ({ config, bindings, observingOnly }) => {
  if (config.broken) throw new Error('config.broken: must not be set');
  if (config.secret && !observingOnly) throw new Error('secret names NO_SUCH_SECRET, which is not set');
  return {
    receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
    observe: async () => ({ acceptances: [], unserved: [], failed: [] }),
    bindings: bindings.map(({ binding, settings }) =>
      binding.bad
        ? { bindingId: binding.bindingId, refused: [{ path: 'binding.bad', message: 'is not allowed' }] }
        : {
            bindingId: binding.bindingId, event: settings?.label ?? 'any', workflow: 'w', cwd: '/p',
            delivered: false, reads: [{ kind: 'wait' }],
          }
    ),
  };
};\n`;

const source = (over: object = {}) => ({
  sourceInstanceId: 'forge',
  module: '',
  observe: { everySeconds: 60 },
  config: {},
  ...over,
});

async function install(host: 'server' | 'wake' = 'server') {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-event-set-')));
  const module = join(root, 'plugin.ts');
  await writeFile(module, PLUGIN);
  const directory = join(root, 'events');
  const files = await writeEventFiles(
    [
      {
        ...source({ module }),
        bindings: [{ binding: { bindingId: 'one' } }, { binding: { bindingId: 'two' } }],
      },
    ],
    directory
  );
  const load = () => createEventSet({ host, bundled: {}, directory });
  const set = load();
  await set.refresh();
  return {
    directory,
    module,
    set,
    load,
    source: join(directory, 'sources', 'forge.json'),
    one: files.one ?? '',
    two: files.two ?? '',
  };
}

/** What the set runs: each binding it was described, by the event it answers. */
const running = ({ sources }: EventSetSnapshot): Record<string, string> =>
  Object.fromEntries(
    sources.flatMap(({ descriptions }) =>
      descriptions.map(({ bindingId, event }) => [bindingId, event])
    )
  );
const stateOf = ({ files }: EventSetSnapshot, file: string) =>
  files.find(entry => entry.file === file)?.state;

/** Changes the file's own JSON, as an editor or `archon event set` does. */
async function edit(file: string, change: object): Promise<void> {
  const document = JSON.parse(await readFile(file, 'utf8')) as object;
  await writeFile(file, JSON.stringify({ ...document, ...change }));
}

describe('a running set', () => {
  test('takes an edited, an added and a removed binding on its next refresh', async () => {
    const { set, one, two, directory } = await install();
    expect(running(set.current)).toEqual({ one: 'any', two: 'any' });

    await edit(one, { settings: { label: 'urgent' } });
    await rm(two);
    await writeEventFiles(
      [
        {
          ...source({ module: join(directory, '..', 'plugin.ts') }),
          bindings: [{ binding: { bindingId: 'three' } }],
        },
      ],
      directory
    );
    const next = await set.refresh();
    expect(running(next)).toEqual({ one: 'urgent', three: 'any' });
    expect(next.faults).toEqual([]);
  });

  test('is the same set until a file changes, and an earlier one never changes under its reader', async () => {
    const { set, one } = await install();
    const before = set.current;
    expect(await set.refresh()).toBe(before);
    await edit(one, { settings: { label: 'urgent' } });
    await set.refresh();
    expect(running(before)).toEqual({ one: 'any', two: 'any' });
    expect(running(set.current)).toEqual({ one: 'urgent', two: 'any' });
  });

  test.each([
    ['is not JSON', '{ not json', 'not JSON'],
    [
      'has a setting it does not know',
      JSON.stringify({
        version: 1,
        sourceInstanceId: 'forge',
        settings: { labelers: ['x'] },
        binding: { bindingId: 'one' },
      }),
      'settings',
    ],
    [
      'is refused by its plugin',
      JSON.stringify({
        version: 1,
        sourceInstanceId: 'forge',
        binding: { bindingId: 'one', bad: true },
      }),
      'binding.bad: is not allowed',
    ],
  ])(
    'keeps the last good version of a binding that %s, names it, and still takes the other changes',
    async (_what, text, reason) => {
      const { set, load, one, two } = await install();
      await edit(one, { settings: { label: 'first' } });
      await set.refresh();

      await writeFile(one, text);
      await edit(two, { settings: { label: 'changed' } });
      const kept = await set.refresh();
      expect(running(kept)).toEqual({ one: 'first', two: 'changed' });
      expect(kept.faults).toMatchObject([{ file: one, reason: expect.stringContaining(reason) }]);
      expect([stateOf(kept, one), stateOf(kept, two)]).toEqual(['last_good', 'loaded']);

      // A process that starts now has no good version: the binding is left out, named, alone.
      const fresh = await load().refresh();
      expect(running(fresh)).toEqual({ two: 'changed' });
      expect(fresh.faults).toMatchObject([{ file: one }]);
      expect(stateOf(fresh, one)).toBe('not_loaded');

      // Repaired, it runs again and nothing is at fault.
      await writeFile(one, '{}');
      await edit(one, { version: 1, sourceInstanceId: 'forge', binding: { bindingId: 'one' } });
      expect((await set.refresh()).faults).toEqual([]);
      expect(running(set.current)).toEqual({ one: 'any', two: 'changed' });
    }
  );

  test('keeps the last good source with its bindings, and a broken source stops no other', async () => {
    const { set, load, source: file, directory, module } = await install();
    await writeEventFiles(
      [
        {
          ...source({ sourceInstanceId: 'other', module }),
          bindings: [{ binding: { bindingId: 'elsewhere' } }],
        },
      ],
      directory
    );
    await edit(file, { config: { broken: true } });
    const kept = await set.refresh();
    expect(running(kept)).toEqual({ one: 'any', two: 'any', elsewhere: 'any' });
    expect(kept.faults).toMatchObject([
      { file, reason: expect.stringContaining('config.broken: must not be set') },
    ]);
    const fresh = await load().refresh();
    expect(running(fresh)).toEqual({ elsewhere: 'any' });
    // Its bindings are not at fault: only the source needs repair.
    expect(fresh.faults.map(fault => fault.file)).toEqual([file]);
  });

  test('a source that is removed stops, and its bindings are named as having none', async () => {
    const { set, source: file, one, two } = await install();
    await rm(file);
    const next = await set.refresh();
    expect(next.sources).toEqual([]);
    expect(next.faults.map(fault => fault.file)).toEqual([one, two]);
    expect(next.faults[0]?.reason).toContain("no event source 'forge' is configured");
  });

  test('a source whose module was missing loads once the module is there, with no file edited', async () => {
    const { set, source: file, module, directory } = await install();
    const late = join(directory, '..', 'late.ts');
    await edit(file, { module: late });
    expect((await set.refresh()).faults[0]?.reason).toContain(late);
    await writeFile(late, await readFile(module, 'utf8'));
    expect((await set.refresh()).faults).toEqual([]);
    expect(stateOf(set.current, file)).toBe('loaded');
  });

  test('two files with one identity are both named, and neither guess is run', async () => {
    const { load, one, directory } = await install();
    const copy = join(directory, 'bindings', 'copy.json');
    await writeFile(copy, await readFile(one, 'utf8'));
    const fresh = await load().refresh();
    expect(running(fresh)).toEqual({ two: 'any' });
    expect(fresh.faults.map(fault => fault.file).sort()).toEqual([copy, one].sort());
  });

  test('a key a newer Archon wrote beside the ones it knows stops no file from loading', async () => {
    const { set, source: file, one } = await install();
    await edit(file, { future: { any: 'shape' } });
    await edit(one, { future: 1, settings: { label: 'urgent' } });
    const next = await set.refresh();
    expect(next.faults).toEqual([]);
    expect(running(next)).toEqual({ one: 'urgent', two: 'any' });
  });

  test('a directory that cannot be listed keeps the whole set, and is named', async () => {
    const { set, one } = await install();
    const bindings = dirname(one);
    await rm(bindings, { recursive: true });
    await writeFile(bindings, 'a file where the directory was');
    const next = await set.refresh();
    expect(running(next)).toEqual({ one: 'any', two: 'any' });
    expect(next.faults).toMatchObject([{ file: bindings }]);
  });
});

describe('what each host loads', () => {
  test('a wake needs no receiving secret; a server names it and takes no deliveries for that source', async () => {
    const wake = await install('wake');
    await edit(wake.source, { config: { secret: 'NO_SUCH_SECRET' } });
    expect((await wake.load().refresh()).faults).toEqual([]);
    const server = await createEventSet({
      host: 'server',
      bundled: {},
      directory: wake.directory,
    }).refresh();
    expect(server.sources).toEqual([]);
    expect(server.faults[0]?.reason).toContain('NO_SUCH_SECRET');
  });

  test('a wake with a webhook address needs the secret of a source that observes, and of no other', async () => {
    const wake = await install('wake');
    const load = () =>
      createEventSet({
        host: 'wake',
        bundled: {},
        directory: wake.directory,
        rings: true,
      }).refresh();
    await edit(wake.source, { config: { secret: 'NO_SUCH_SECRET' } });
    expect((await load()).faults).toMatchObject([
      { file: wake.source, reason: expect.stringContaining('NO_SUCH_SECRET') },
    ]);
    await edit(wake.source, { observe: undefined });
    expect((await load()).faults).toEqual([]);
  });

  test('an install with no event files has an empty set and no fault', async () => {
    const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-event-set-')));
    await mkdir(join(root, 'home'));
    const set = createEventSet({
      host: 'wake',
      bundled: {},
      directory: join(root, 'home', 'events'),
    });
    expect(await set.refresh()).toEqual({ sources: [], files: [], faults: [] });
  });
});
