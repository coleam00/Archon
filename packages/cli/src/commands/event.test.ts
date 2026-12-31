/**
 * The commands that change the owned event files, on the command line: each edit is checked
 * with the source's plugin, keeps what it does not name, and leaves the file alone when refused.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventsRead } from '@archon/core/workflows/events-read';
import { trackTempRoots } from '@archon/paths/test-utils';
import { captureCli } from '../test-support/command';

const trackTempRoot = trackTempRoots();
const savedHome = process.env.ARCHON_HOME;
let root: string;
let home: string;
/** What `ARCHON_WEBHOOK_SOURCES` names. */
let oldSources: string;

beforeEach(async () => {
  root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'archon-event-cli-'))));
  home = join(root, 'home');
  oldSources = '';
});
afterAll(() => {
  if (savedHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = savedHome;
});

/** `archon event …` on the scratch install. */
const event = (...args: string[]) =>
  captureCli(['event', ...args], { ARCHON_HOME: home, ARCHON_WEBHOOK_SOURCES: oldSources });
async function did(...args: string[]): Promise<Record<string, unknown>> {
  const { status, stdout, output } = await event(...args, '--json');
  if (status !== 0) throw new Error(output);
  return JSON.parse(stdout) as Record<string, unknown>;
}
const write = async (name: string, document: object): Promise<string> => {
  const file = join(root, name);
  await writeFile(file, JSON.stringify(document));
  return file;
};
/** Runs `args` in both modes: refused with `code`, or exit 1 with none, and `reason` said. */
async function refuses(args: string[], code: string | undefined, reason: string): Promise<void> {
  const status = code === undefined ? 1 : 2;
  const text = await event(...args);
  expect([text.status, text.output], args.join(' ')).toEqual([
    status,
    expect.stringContaining(reason),
  ]);
  const json = await event(...args, '--json');
  expect(json.status, args.join(' ')).toBe(status);
  const said = expect.stringContaining(reason);
  expect(JSON.parse(json.stdout), args.join(' ')).toEqual(
    code === undefined
      ? { ok: false, error: said }
      : { ok: false, refusal: { code, message: said } }
  );
}
const read = async (file: unknown) => JSON.parse(await readFile(String(file), 'utf8')) as object;

const addSource = async (over: object = {}) =>
  did(
    'source',
    'add',
    await write('source.json', {
      ...{ version: 1, sourceInstanceId: 'github', module: 'archon:github' },
      config: { version: 1, host: 'github.com' },
      ...over,
    })
  );
/** A file as `pack bindings` writes it, for a label binding. */
const generated = (over: object = {}, binding: object = {}) => ({
  version: 1,
  pack: { key: 'pack', repository: 'github.com/acme/web', binding: 'intake' },
  ...over,
  binding: {
    ...{ bindingId: 'intake', hostId: 'host', runAsUserId: 'user', resource: 'one' },
    overlap: 'queue',
    launch: { cwd: '/srv/web', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
    selector: {
      kind: 'label.changed',
      actions: ['added'],
      repository: { host: 'github.com', path: 'acme/web' },
      predicates: [{ field: 'label.name', equals: 'factory' }],
    },
    inputMapping: {},
    ...binding,
  },
});

describe('archon event', () => {
  test('a regenerated binding takes the new part and keeps what the user chose and a newer Archon wrote', async () => {
    await addSource({ observe: { everySeconds: 60 } });
    const file = await write('intake.json', generated({ settings: { labellers: ['Wirasm'] } }));
    const { file: owned } = await did('add', file, '--label', 'ship-it');
    expect(await read(owned)).toMatchObject({
      sourceInstanceId: 'github',
      settings: { label: 'ship-it', labellers: ['Wirasm'] },
    });
    await writeFile(String(owned), JSON.stringify({ ...(await read(owned)), future: { a: 1 } }));

    // The pack's next version, applied again: its own part changes, nothing else does.
    const next = await write('next.json', generated({}, { resource: 'two' }));
    expect(await did('add', next)).toMatchObject({ replaced: true, file: owned });
    const { binding, settings, ...rest } = (await read(owned)) as ReturnType<typeof generated> & {
      settings: unknown;
    };
    expect(binding).toEqual(generated({}, { resource: 'two' }).binding);
    expect(settings).toEqual({ label: 'ship-it', labellers: ['Wirasm'] });
    expect(rest).toMatchObject({ future: { a: 1 }, pack: { binding: 'intake' } });

    await did('set', 'intake', '--labellers', 'octo', '--no-label');
    expect(await read(owned)).toMatchObject({
      settings: { labellers: ['octo'] },
      future: { a: 1 },
    });
    await did('set', 'intake', '--no-labellers');
    expect(await read(owned)).not.toHaveProperty('settings');
  });

  test("a source's interval and config are the user's, and change apart", async () => {
    const { file } = await addSource();
    expect(await did('source', 'set', 'github', '--every', '45')).toMatchObject({
      everySeconds: 45,
    });
    const config = await write('config.json', {
      ...{ version: 1, host: 'github.com', webhookSecretEnv: 'HOOK' },
    });
    await did('source', 'set', 'github', '--config', config);
    expect(await read(file)).toMatchObject({
      observe: { everySeconds: 45 },
      config: { webhookSecretEnv: 'HOOK' },
    });
    await did('source', 'set', 'github', '--no-observe');
    expect(await read(file)).not.toHaveProperty('observe');
  });

  test('refuses an edit its plugin or schema would not load, naming the field, and leaves the file as it was', async () => {
    const { file: source } = await addSource({
      ...{ observe: { everySeconds: 60 } },
      config: { version: 1, host: 'github.com', webhookSecretEnv: 'HOOK' },
    });
    const { file: owned } = await did('add', await write('intake.json', generated()));
    const before = [await readFile(String(owned), 'utf8'), await readFile(String(source), 'utf8')];
    const bad = await write('bad.json', generated({}, { selector: { kind: 'label.changed' } }));
    const comment = await write(
      'comment.json',
      generated({}, { bindingId: 'c', selector: { kind: 'comment.changed', actions: ['created'] } })
    );
    // A code is a refusal, with exit 2; none is a wrong use or a document that does not read.
    for (const [args, code, reason] of [
      [['add', bad], 'source_refused', 'binding.selector'],
      [['add', comment, '--label', 'x'], 'source_refused', 'settings.label'],
      [['add', comment, '--source', 'other'], 'unknown_source', "No event source 'other'"],
      [['set', 'intake'], undefined, 'Pass what to set'],
      [['set', 'intake', '--label', 'x', '--no-label'], undefined, 'not both'],
      [['set', 'other', '--label', 'x'], 'unknown_binding', "No event binding 'other'"],
      [['source', 'add', source], 'source_exists', 'is already configured'],
      [['source', 'set', 'github', '--every', '5'], undefined, 'observe.everySeconds'],
      // Its deliveries only ring for a read, so it must observe as well.
      [
        ['source', 'set', 'github', '--no-observe'],
        'source_refused',
        'its source must observe as well',
      ],
      [['source', 'set', 'other', '--no-observe'], 'unknown_source', "No event source 'other'"],
      [['source', 'remove', 'other'], 'unknown_source', "No event source 'other'"],
      [['source', 'remove', 'github'], 'source_in_use', 'still has 1 binding(s): intake'],
      [['remove', 'other'], 'unknown_binding', "No event binding 'other'"],
      [['nonsense'], undefined, 'Unknown event subcommand: nonsense'],
    ] as const)
      await refuses(args.map(String), code, reason);
    expect([await readFile(String(owned), 'utf8'), await readFile(String(source), 'utf8')]).toEqual(
      before
    );
    expect(await readdir(join(home, 'events', 'bindings'))).toEqual(['intake.json']);
  });

  test('two sources may hold one binding id, and a command says which it means', async () => {
    const file = await write('intake.json', generated());
    await refuses(['add', file], 'no_source', 'No event source is configured');
    await addSource();
    await addSource({ sourceInstanceId: 'second' });
    await refuses(['add', file], 'source_ambiguous', 'Name one with --source: github, second');
    await did('add', file, '--source', 'github');
    await did('add', file, '--source', 'second');
    await refuses(['remove', 'intake'], 'binding_ambiguous', 'both match');
    await refuses(['set', 'intake', '--no-label'], 'binding_ambiguous', 'both match');
    await did('remove', 'intake', '--source', 'second');
    expect(await readdir(join(home, 'events', 'bindings'))).toEqual(['intake.json']);
  });

  test('a source that several files hold is not changed or removed', async () => {
    const { file } = await addSource();
    await copyFile(String(file), join(home, 'events', 'sources', 'copy.json'));
    const set = ['source', 'set', 'github', '--every', '45'];
    await refuses(set, 'source_ambiguous', 'both match');
    await refuses(['source', 'remove', 'github'], 'source_ambiguous', 'both match');
    expect(await read(file)).not.toHaveProperty('observe');
  });

  test('beside an old sources file not yet moved, add refuses and changes nothing; after the move it works', async () => {
    const { binding } = generated();
    oldSources = await write('old.json', {
      version: 1,
      sources: [
        {
          ...{ sourceInstanceId: 'production', module: 'archon:github' },
          observe: { everySeconds: 300 },
          config: { version: 1, host: 'github.com', bindings: [binding] },
        },
      ],
    });
    const file = await write('intake.json', generated());
    await refuses(['add', file, '--source', 'github'], 'not_moved', oldSources);
    expect(existsSync(join(home, 'events'))).toBe(false);

    // The variable is still set after the move, and no longer holds anything back.
    await did('move');
    expect(await did('add', file)).toMatchObject({ replaced: true, source: 'production' });
    expect(await readdir(join(home, 'events', 'bindings'))).toEqual(['intake.json']);
    expect((await event('add', file, '--source', 'github')).status).toBe(0);
  });

  test('ids that differ only in case each get a file of their own', async () => {
    await addSource();
    for (const [bindingId, resource] of [
      ['intake', 'a'],
      ['Intake', 'b'],
      ['INTAKE', 'c'],
    ] as const)
      expect(
        await did('add', await write('one.json', generated({}, { bindingId, resource })))
      ).toMatchObject({ replaced: false });
    const { projects } = (await did('list')) as unknown as EventsRead;
    const ids = projects.flatMap(({ events }) => events.map(({ bindingId }) => bindingId));
    expect(ids.sort()).toEqual(['INTAKE', 'Intake', 'intake']);
  });

  test('list prints each binding with what starts it, what was set and its file', async () => {
    await addSource({ observe: { everySeconds: 60 } });
    await did('add', await write('intake.json', generated()), '--labellers', 'Wirasm');
    const { stdout } = await event('list');
    expect(stdout).toContain('github: archon:github, polled every 60s');
    expect(stdout).toContain('intake (github) starts w: label.changed on github.com/acme/web');
    expect(stdout).toContain('observed every 60s');
    expect(stdout).toContain('label factory, added by Wirasm');
    expect(stdout).toContain('set: labellers Wirasm');
    expect(stdout).toContain(join(home, 'events', 'bindings', 'intake.json'));

    await writeFile(join(home, 'events', 'sources', 'github.json'), '{');
    const broken = (await event('list')).stdout;
    expect(broken).not.toContain('No event source is configured');
    expect(broken).toContain('its source does not load, so nothing starts it');
  });
});
