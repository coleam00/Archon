/**
 * `archon pack bindings --apply` on a pack's event bindings, on the command line against a
 * scratch install: what it changes in the owned event files, and what stays the user's.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { closeDatabase } from '@archon/core/db/connection';
import { findOrCreateUserByPlatformIdentity } from '@archon/core/db/users';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { githubSourceBinding } from '@archon/adapters/forge/github/source-config';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { ConfiguredBinding } from '@archon/workflows/webhook-source-plugin';
import { captureCli } from '../test-support/command';
import type { appliedJson } from './pack-apply';

type Applied = ReturnType<typeof appliedJson>;
type Json = Record<string, unknown> & {
  pack?: { digest?: string };
  binding: Record<string, unknown>;
  settings?: Record<string, unknown>;
};

const trackTempRoot = trackTempRoots();
const savedHome = process.env.ARCHON_HOME;
const savedDatabaseUrl = process.env.DATABASE_URL;
let root: string;
let home: string;
let cwd: string;
let runAs: string;
/** What `ARCHON_WEBHOOK_SOURCES` names. */
let oldSources: string;

/** One event binding of the fixture pack. */
const eventBinding = (id: string, event: string, resource = id) => `  ${id}:
    workflow: fixture-work
    resource: ${resource}
    overlap: queue
    event: ${event}
`;
const LABEL = (name: string) =>
  `{ kind: label.changed, actions: [added], predicates: [{ field: label.name, equals: ${name} }] }`;
const INTAKE = eventBinding('intake', LABEL('factory'));
const OPENED = eventBinding('opened', '{ kind: issue.lifecycle, actions: [opened] }');
/** Fire-only, so it is registered in the triggers directory. */
const FOLLOW = (resource: string) => `  follow:
    workflow: fixture-work
    resource: ${resource}
    overlap: queue
`;

/** Installs a version of the pack: its bindings. */
const writePack = (...bindings: string[]) =>
  writeFile(
    join(cwd, '.archon', 'workflows', 'fixture', '.pack', 'pack.yaml'),
    bindings.length === 0 ? 'bindings: {}\n' : `bindings:\n${bindings.join('')}`
  );

beforeEach(async () => {
  root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'archon-pack-events-'))));
  oldSources = '';
  [home, cwd] = [join(root, 'home'), join(root, 'checkout')];
  process.env.ARCHON_HOME = home;
  process.env.DATABASE_URL = '';
  try {
    const user = await findOrCreateUserByPlatformIdentity('cli', 'pack-operator', 'pack-operator');
    if (!user) throw new Error('Expected a user');
    runAs = user.id;
  } finally {
    await closeDatabase();
  }
  const pack = join(cwd, '.archon', 'workflows', 'fixture');
  await mkdir(join(pack, '.pack'), { recursive: true });
  await mkdir(join(pack, 'fixture-work'));
  execFileSync('git', ['init', '-q', cwd]);
  await writeFile(
    join(cwd, '.archon', 'config.yaml'),
    'defaults:\n  loadDefaultWorkflows: false\n  loadDefaultCommands: false\n'
  );
  await writeFile(
    join(pack, 'fixture-work', 'fixture-work.yaml'),
    'name: fixture-work\ndescription: d\nnodes:\n  - id: a\n    bash: echo hi\n'
  );
});
afterAll(() => {
  if (savedHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = savedHome;
  if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDatabaseUrl;
});

const archon = (...args: string[]) =>
  captureCli([...args, '--cwd', cwd], {
    ...{ ARCHON_HOME: home, ARCHON_WEBHOOK_SOURCES: oldSources, ARCHON_TRIGGER_HOST: '' },
    DEFAULT_AI_ASSISTANT: '',
  });
async function did(...args: string[]): Promise<Record<string, unknown>> {
  const { status, stdout, output } = await archon(...args, '--json');
  if (status !== 0) throw new Error(output);
  return JSON.parse(stdout) as Record<string, unknown>;
}

const applyArgs = (repo: string, flags: readonly string[]) => [
  ...['pack', 'bindings', 'fixture', '--repo', `github.com/${repo}`],
  ...['--host', 'host-1', '--run-as', runAs, '--apply', ...flags],
];
const WIDGETS = 'acme/widgets';
const apply = async (...flags: string[]): Promise<Applied> =>
  (await did(...applyArgs(WIDGETS, flags))).applied as Applied;
/** Why the apply is refused; it must change no file. */
async function refusal(...flags: string[]): Promise<string> {
  const before = await tree(home);
  const { status, output } = await archon(...applyArgs(WIDGETS, flags));
  expect(status).toBe(1);
  expect(await tree(home)).toEqual(before);
  return output;
}

/** Every binding, source and trigger file under `dir`, with its text. */
async function tree(dir: string): Promise<Record<string, string>> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  const files = entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => join(entry.parentPath, entry.name))
    .sort();
  return Object.fromEntries(
    await Promise.all(
      files.map(async file => [relative(dir, file), await readFile(file, 'utf8')] as const)
    )
  );
}
const events = () => tree(join(home, 'events'));
const read = async (file: string) => JSON.parse(await readFile(file, 'utf8')) as Json;
const edit = async (file: string, change: (document: Json) => object) =>
  writeFile(file, JSON.stringify(change(await read(file))));

/** The one file of `id` in a directory of the install. */
async function fileOf(directory: string, id: string, repo = WIDGETS): Promise<string> {
  const path = join(home, directory);
  const named = `fixture-${repo.replaceAll('/', '-')}-${id}-`;
  const [file, ...others] = (await readdir(path)).filter(name => name.startsWith(named));
  if (file === undefined || others.length > 0) throw new Error(`expected one file for ${id}`);
  return join(path, file);
}
const owned = (id: string, repo?: string) => fileOf('events/bindings', id, repo);
const generated = (id: string) => fileOf(`bindings/${WIDGETS}`, id);
/** Runs a printed command, as a shell reads its words. */
const run = (command: string) =>
  did(
    ...command
      .split(' ')
      .slice(1)
      .map(word => word.replace(/^'(.*)'$/, '$1'))
  );
const idOf = (file: string) => basename(file, '.json');

const source = async (sourceInstanceId: string, module = 'archon:github') => {
  const file = join(root, `${sourceInstanceId}.json`);
  await writeFile(
    file,
    JSON.stringify({
      ...{ version: 1, sourceInstanceId, module, observe: { everySeconds: 300 } },
      config: { version: 1, host: 'github.com' },
    })
  );
  await did('event', 'source', 'add', file);
};
const NO_CHANGE = {
  ...{ added: [], replaced: [], takenOver: [], rewritten: [], removed: [], edited: [] },
};

describe('the event bindings of a pack apply', () => {
  test('a fresh install gets one GitHub source for every repository, and applying again changes nothing', async () => {
    await writePack(INTAKE, OPENED);
    const planned = await apply('--dry-run');
    expect(planned.events.sources).toMatchObject([
      { id: 'github', created: true, everySeconds: 60 },
    ]);
    expect(planned.events.added).toHaveLength(2);
    expect(await tree(home)).toEqual({});

    const { status, stdout } = await archon(...applyArgs(WIDGETS, []));
    expect(status).toBe(0);
    expect(stdout).not.toContain('archon event add');
    const first = await tree(home);
    expect(JSON.parse(first[join('events', 'sources', 'github.json')] ?? '')).toMatchObject({
      ...{ module: 'archon:github', observe: { everySeconds: 60 } },
    });
    expect((await read(await owned('intake'))).sourceInstanceId).toBe('github');
    const again = await apply();
    expect(again).toMatchObject({ ...NO_CHANGE, out: NO_CHANGE, events: NO_CHANGE });
    expect(await tree(home)).toEqual(first);

    const second = (await did(...applyArgs('acme/gadgets', []))).applied as Applied;
    expect(second.events.sources).toMatchObject([{ id: 'github', created: false }]);
    expect((await read(await owned('intake', 'acme/gadgets'))).sourceInstanceId).toBe('github');
    const both = await tree(home);
    expect(both).toMatchObject(first);
    expect(Object.keys(both).filter(file => file.includes('sources'))).toHaveLength(1);
    const { faults } = (await did('event', 'list')) as { faults?: unknown[] };
    expect(faults ?? []).toEqual([]);
  });

  test("who may label, the label's name and the interval stay as set, once, through a pack update", async () => {
    await writePack(INTAKE, OPENED);
    await apply('--labellers', 'Wirasm');
    await did('event', 'set', idOf(await owned('intake')), '--label', 'ship-it');
    await did('event', 'source', 'set', 'github', '--every', '45');

    await writePack(eventBinding('intake', LABEL('factory'), 'other'), OPENED);
    expect((await apply()).events.replaced).toHaveLength(1);
    const { binding, settings } = await read(await owned('intake'));
    expect(binding.resource).toContain(':other');
    expect(settings).toEqual({ label: 'ship-it', labellers: ['Wirasm'] });
    expect(await read(join(home, 'events', 'sources', 'github.json'))).toMatchObject({
      observe: { everySeconds: 45 },
    });
    // One list for the settings, not a second in the generated copy.
    expect(await read(await generated('intake'))).not.toHaveProperty('settings');

    await apply('--labellers', 'octo');
    expect((await read(await owned('intake'))).settings).toEqual({
      label: 'ship-it',
      labellers: ['octo'],
    });
  });

  test('replaces a changed binding and removes a dropped one, beside a hand-added one', async () => {
    await writePack(INTAKE, OPENED);
    await apply();
    const hand = join(root, 'hand.json');
    const { pack: _pack, ...document } = await read(await owned('opened'));
    await writeFile(
      hand,
      JSON.stringify({ ...document, binding: { ...document.binding, bindingId: 'mine' } })
    );
    await did('event', 'add', hand);
    const mine = await readFile(join(home, 'events', 'bindings', 'mine.json'), 'utf8');

    const intake = idOf(await owned('intake'));
    const opened = idOf(await owned('opened'));
    await writePack(eventBinding('intake', LABEL('build-it')));
    expect((await apply()).events).toMatchObject({ replaced: [intake], removed: [opened] });
    expect(JSON.stringify(await read(await owned('intake')))).toContain('build-it');
    expect(Object.keys(await events())).toEqual([
      join('bindings', `${intake}.json`),
      join('bindings', 'mine.json'),
      join('sources', 'github.json'),
    ]);
    expect(await readFile(join(home, 'events', 'bindings', 'mine.json'), 'utf8')).toBe(mine);
  });

  test('keeps an edited file of any set, says how to keep or drop the edit, and applies the rest', async () => {
    await writePack(INTAKE, OPENED, FOLLOW('one'));
    await apply('--labellers', 'Wirasm');
    const edited = [await owned('intake'), await fileOf('triggers', 'follow')];
    for (const file of edited)
      await edit(file, ({ binding, ...rest }) => ({
        ...rest,
        binding: { ...binding, resource: 'mine' },
      }));
    const before = await Promise.all(edited.map(file => readFile(file, 'utf8')));

    await writePack(
      eventBinding('intake', LABEL('factory'), 'two'),
      eventBinding('opened', '{ kind: issue.lifecycle, actions: [opened] }', 'two'),
      FOLLOW('two')
    );
    // `--force` takes over what was written by hand, and drops no edit.
    const applied = await apply('--force');
    expect(await Promise.all(edited.map(file => readFile(file, 'utf8')))).toEqual(before);
    expect(applied.events.replaced).toEqual([idOf(await owned('opened'))]);
    const kept = [...applied.events.edited, ...applied.edited];
    expect(kept.map(({ file, dropped }) => ({ file, dropped }))).toEqual(
      edited.map(file => ({ file, dropped: false }))
    );
    const { stdout } = await archon(...applyArgs(WIDGETS, []));
    for (const { file, keep, drop } of kept)
      for (const said of [file, keep, drop]) expect(stdout).toContain(said);
    expect(await refusal('--labellers', 'octo')).toContain('--labellers octo');

    // The commands it names put the pack's binding back, with the settings as they were.
    for (const { drop } of kept) await run(drop);
    for (const file of edited)
      expect((await read(file)).binding.resource).toEqual(expect.stringContaining(':two'));
    expect((await read(edited[0] ?? '')).settings).toEqual({ labellers: ['Wirasm'] });
    expect(await apply()).toMatchObject({ edited: [], events: NO_CHANGE });

    // An edited binding the pack drops stays registered, and is named.
    await edit(edited[0] ?? '', ({ binding, ...rest }) => ({
      ...rest,
      binding: { ...binding, resource: 'mine' },
    }));
    await writePack(OPENED);
    const [gone] = (await apply()).events.edited;
    expect(gone).toMatchObject({ dropped: true });
    await run(gone?.drop ?? '');
    await expect(owned('intake')).rejects.toThrow();
  });

  describe("which of the bindings run is the user's choice", () => {
    const CLOSED = eventBinding('closed', '{ kind: issue.lifecycle, actions: [closed] }');
    const v = (resource: string) => [
      eventBinding('intake', LABEL('factory'), resource),
      eventBinding('opened', '{ kind: issue.lifecycle, actions: [opened] }', resource),
    ];
    const leftOut = ({ events: { left } }: Applied) =>
      left.flatMap(binding => ('register' in binding ? [binding] : []));
    const registered = async () =>
      Object.keys(await events())
        .filter(file => file.startsWith('bindings'))
        .map(file => /widgets-(\w+)-/.exec(file)?.[1]);

    test('one the user removed stays out through updates, and the printed command registers it for good', async () => {
      await writePack(...v('one'));
      await apply('--labellers', 'Wirasm');
      const intake = idOf(await owned('intake'));
      await did('event', 'remove', intake);

      for (const version of ['two', 'three']) {
        await writePack(...v(version));
        const planned = await apply('--dry-run');
        const applied = await apply();
        expect(planned.events).toEqual(applied.events);
        expect(leftOut(applied).map(({ name }) => name)).toEqual([intake]);
        expect(applied.events).toMatchObject({
          added: [],
          new: [],
          replaced: [expect.any(String)],
        });
        expect(await registered()).toEqual(['opened']);
      }
      await apply('--labellers', 'octo');
      // Passed once, it stays with the binding left out.
      const { stdout } = await archon(...applyArgs(WIDGETS, []));
      const [left] = leftOut(await apply());
      expect(left?.labellers).toEqual(['octo']);
      expect(stdout).toContain(left?.register);

      await run(left?.register ?? '');
      expect(await read(await owned('intake'))).toMatchObject({
        binding: { resource: expect.stringContaining(':three') },
        settings: { labellers: ['octo'] },
      });
      await writePack(...v('four'));
      const updated = await apply();
      expect(updated.events).toMatchObject({ left: [], replaced: [intake, expect.any(String)] });
      expect((await read(await owned('intake'))).settings).toEqual({ labellers: ['octo'] });
    });

    /** The command's binding is registered with the labellers its line gives. */
    const registersAsSaid = async (applied: Applied, expected: string[]) => {
      const [left] = leftOut(applied);
      expect(left?.labellers).toEqual(expected);
      await run(left?.register ?? '');
      expect((await read(await owned('intake'))).settings?.labellers).toEqual(expected);
    };
    /** An install that left `intake` out, and has `more` when `labellers` are given. */
    const without = async (...labellers: string[]) => {
      await writePack(INTAKE, OPENED, eventBinding('more', LABEL('more')));
      await apply(...labellers);
      await did('event', 'remove', idOf(await owned('intake')));
    };

    test("a command from a dry run registers who its line says: the others' labellers, or the flag's", async () => {
      await without('--labellers', 'Wirasm,octo');
      await registersAsSaid(await apply('--dry-run'), ['Wirasm', 'octo']);
      await did('event', 'remove', idOf(await owned('intake')));
      await registersAsSaid(await apply('--dry-run', '--labellers', 'Cole'), ['Cole']);
    });

    test('so does one from an apply that keeps an edited copy', async () => {
      await without('--labellers', 'Wirasm');
      await edit(await generated('intake'), ({ binding, ...rest }) => ({
        ...rest,
        binding: { ...binding, resource: 'mine' },
      }));
      const applied = await apply('--labellers', 'octo');
      expect(applied.out.edited).toHaveLength(1);
      expect(await read(await generated('intake'))).not.toHaveProperty('settings');
      await registersAsSaid(applied, ['octo']);
    });

    test("labellers taken from the pack's others follow them, while it is left out", async () => {
      await without('--labellers', 'Wirasm');
      await apply();
      await did('event', 'set', idOf(await owned('more')), '--labellers', 'octo');
      await registersAsSaid(await apply(), ['octo']);
    });

    const plain = () => applyArgs(WIDGETS, []).filter(flag => flag !== '--apply');

    test('one the pack gained is new although its file was written before the apply', async () => {
      await writePack(OPENED);
      await apply();
      await writePack(OPENED, INTAKE, CLOSED);
      expect((await archon(...plain(), '--only', 'closed')).status).toBe(0);
      expect((await apply('--dry-run')).events.new).toHaveLength(2);
      expect((await archon(...plain(), '--force')).status).toBe(0);
      const applied = await apply();
      expect(applied.events.new).toHaveLength(2);
      expect(leftOut(applied)).toEqual([]);
      expect(await registered()).toEqual(['closed', 'intake', 'opened']);
    });

    test('one whose copy was edited before the first apply stays out, until the edit is dropped', async () => {
      await writePack(OPENED, CLOSED);
      expect((await archon(...plain())).status).toBe(0);
      await edit(await generated('closed'), ({ binding, ...rest }) => ({
        ...rest,
        binding: { ...binding, resource: 'mine' },
      }));
      await apply();
      const applied = await apply();
      expect(leftOut(applied)).toHaveLength(1);
      expect(await registered()).toEqual(['opened']);
      expect(applied.out.edited[0]?.drop).toContain('which can register it');
      expect((await archon(...plain(), '--only', 'closed', '--force')).status).toBe(0);
      expect((await apply()).events.new).toHaveLength(1);
    });

    test('an install that has four of seven keeps four', async () => {
      const ids = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'];
      const seven = (resource: string) =>
        ids.map(id =>
          eventBinding(id, '{ kind: issue.lifecycle, actions: [opened] }', `${id}-${resource}`)
        );
      // All were written, as an apply before 0.21 left them, and four were added by hand.
      await writePack(...seven('one'));
      expect((await archon(...plain())).status).toBe(0);
      await source('production');
      for (const id of ids.slice(0, 4)) await did('event', 'add', await generated(id));

      for (const version of ['two', 'three']) {
        await writePack(...seven(version));
        const applied = await apply();
        expect(applied.events.replaced).toHaveLength(4);
        expect(leftOut(applied)).toHaveLength(3);
        expect(await registered()).toEqual(ids.slice(0, 4));
      }
    });

    test('one added and removed by hand before the first apply stays out, and the rest are added', async () => {
      await writePack(INTAKE, OPENED);
      expect((await archon(...plain())).status).toBe(0);
      await source('production');
      await did('event', 'add', await generated('intake'));
      await did('event', 'remove', idOf(await owned('intake')));
      const applied = await apply();
      expect(leftOut(applied).map(({ name }) => name)).toEqual([idOf(await generated('intake'))]);
      expect(applied.events.new).toEqual([]);
      expect(await registered()).toEqual(['opened']);
    });

    test('with only some ever written, or all written again without an apply, the rest stay out', async () => {
      await source('production');
      await writePack(INTAKE, OPENED, CLOSED);
      // Nothing says the pack had no others, so none of them counts as new.
      expect((await archon(...plain(), '--only', 'opened')).status).toBe(0);
      await did('event', 'add', await generated('opened'));
      expect(leftOut(await apply())).toHaveLength(2);

      await did('event', 'remove', idOf(await owned('opened')));
      expect((await archon(...plain(), '--force')).status).toBe(0);
      expect(leftOut(await apply())).toHaveLength(3);
      expect(await registered()).toEqual([]);
    });

    test('one the pack gained is registered and named as new, beside one left out', async () => {
      await writePack(INTAKE, OPENED);
      expect((await apply()).events.new).toEqual([]);
      await did('event', 'remove', idOf(await owned('intake')));
      await writePack(INTAKE, OPENED, CLOSED);
      const { stdout } = await archon(...applyArgs(WIDGETS, ['--dry-run']));
      const applied = await apply();
      const closed = idOf(await owned('closed'));
      expect(applied.events).toMatchObject({ added: [closed], new: [closed] });
      expect(stdout).toContain(`${closed} (new in the pack)`);
      expect(await registered()).toEqual(['closed', 'opened']);
    });

    test('with every one removed, and the source too, none comes back until its command is run', async () => {
      await writePack(INTAKE);
      await apply('--labellers', 'Wirasm');
      await did('event', 'remove', idOf(await owned('intake')));
      await did('event', 'source', 'remove', 'github');
      const applied = await apply();
      expect(applied.events).toMatchObject({ added: [], sources: [] });
      expect(await events()).toEqual({});
      const [left] = leftOut(applied);
      // The removed file was the only place that said who may start it.
      expect(left?.labellers).toBeNull();
      await run(`${left?.register ?? ''} --labellers Wirasm`);
      expect(await registered()).toEqual(['intake']);
      // Its source came with it.
      expect(Object.keys(await events())).toContain(join('sources', 'github.json'));
      expect((await apply()).events).toMatchObject({ left: [], added: [] });
    });
  });

  test('a trigger file without a digest is replaced when it equals its --out copy, and kept when it does not', async () => {
    const fires = (resource: string) => [
      FOLLOW(resource),
      FOLLOW(resource).replace('follow', 'then'),
    ];
    await writePack(...fires('one'));
    await apply();
    const files = [await fileOf('triggers', 'follow'), await fileOf('triggers', 'then')];
    const undated = ({ pack: { digest: _digest, ...pack } = {}, ...rest }: Json) => ({
      ...rest,
      pack,
    });
    for (const file of [...files, await generated('follow'), await generated('then')])
      await edit(file, undated);
    await edit(files[1] ?? '', ({ binding, ...rest }) => ({
      ...rest,
      binding: { ...binding, resource: 'mine' },
    }));

    await writePack(...fires('two'));
    const applied = await apply();
    expect(applied.replaced).toEqual([basename(files[0] ?? '')]);
    expect(applied.edited.map(({ file }) => file)).toEqual([files[1] ?? '']);
    expect(applied.out.replaced).toHaveLength(2);
  });

  describe('bindings registered without provenance, as `event move` carries them', () => {
    const unowned = ({ pack: _pack, ...rest }: Json) => rest;
    const running = async (file: string) =>
      githubSourceBinding((await read(file)) as unknown as ConfiguredBinding);

    test("the pack's own are adopted as they run, and a later version updates them", async () => {
      await writePack(INTAKE, OPENED);
      await apply('--labellers', 'Wirasm');
      const intake = await owned('intake');
      const opened = await owned('opened');
      for (const file of [intake, opened]) await edit(file, unowned);
      const before = await running(intake);
      expect((await apply()).events.rewritten).toEqual([idOf(intake), idOf(opened)]);
      // The same source, id and binding, settings and all, so what it has seen stays seen.
      expect(await running(intake)).toEqual(before);
      expect((await read(intake)).pack).toBeDefined();
      expect(Object.keys(await events())).toHaveLength(3);

      // Even when the update comes first: they equal what the last apply wrote to --out.
      for (const file of [intake, opened]) await edit(file, unowned);
      await writePack(eventBinding('intake', LABEL('factory'), 'two'));
      expect((await apply()).events).toMatchObject({
        replaced: [idOf(intake)],
        removed: [idOf(opened)],
      });
      expect((await read(intake)).settings).toEqual({ labellers: ['Wirasm'] });
    });

    test('an install that still names its old sources file refuses until it is moved, and has each once', async () => {
      await writePack(INTAKE);
      expect((await archon(...applyArgs(WIDGETS, []).filter(f => f !== '--apply'))).status).toBe(0);
      const { binding } = await read(await generated('intake'));
      const selector = binding.selector as { predicates: object[] };
      const limit = { field: 'label.actor.login', in: ['Wirasm'] };
      oldSources = join(root, 'old.json');
      await writeFile(
        oldSources,
        JSON.stringify({
          version: 1,
          sources: [
            {
              ...{ sourceInstanceId: 'production', module: 'archon:github' },
              observe: { everySeconds: 300 },
              config: {
                ...{ version: 1, host: 'github.com' },
                bindings: [
                  {
                    ...binding,
                    selector: { ...selector, predicates: [...selector.predicates, limit] },
                  },
                ],
              },
            },
          ],
        })
      );
      expect(await refusal()).toContain('archon event move');

      // The variable is still set after the move, and no longer holds anything back.
      await did('event', 'move');
      const { events: applied } = await apply();
      expect(applied).toMatchObject({ added: [], sources: [{ id: 'production', created: false }] });
      expect(applied.rewritten).toEqual([idOf(await owned('intake'))]);
      expect((await read(await owned('intake'))).settings).toEqual({ labellers: ['Wirasm'] });
      expect(Object.keys(await events())).toHaveLength(2);
    });

    test('one that differs refuses and names the field, and --force keeps its settings', async () => {
      await writePack(INTAKE, OPENED);
      await apply('--labellers', 'Wirasm');
      const intake = await owned('intake');
      await edit(intake, document => ({
        ...unowned(document),
        binding: { ...document.binding, resource: 'mine' },
      }));
      const said = await refusal();
      for (const part of [intake, 'in resource.', 'archon event set']) expect(said).toContain(part);
      expect((await apply('--force')).events.takenOver).toEqual([idOf(intake)]);
      expect(await read(intake)).toMatchObject({
        binding: { resource: 'fixture:github.com/acme/widgets:intake' },
        settings: { labellers: ['Wirasm'] },
      });
    });

    test('an id two sources have, or a file that may have it, refuses', async () => {
      await writePack(INTAKE);
      await apply();
      const intake = await owned('intake');
      await source('second');
      await did('event', 'add', intake, '--source', 'second');
      const said = await refusal();
      for (const id of ['github', 'second'])
        expect(said).toContain(`archon event remove ${idOf(intake)} --source ${id}`);

      for (const file of await readdir(join(home, 'events', 'bindings')))
        await rm(join(home, 'events', 'bindings', file));
      await writeFile(intake, '{');
      expect(await refusal('--source', 'github')).toContain(intake);
    });
  });

  describe('who may start work', () => {
    const MORE = eventBinding('more', LABEL('more'));
    const labellers = async (id: string) => (await read(await owned(id))).settings?.labellers;

    test("a new label binding takes the pack's one list, also from a binding it replaces", async () => {
      await writePack(INTAKE);
      await apply('--labellers', 'Wirasm');
      await writePack(INTAKE, MORE);
      expect((await apply()).events.open).toEqual([]);
      expect(await labellers('more')).toEqual(['Wirasm']);

      await writePack(eventBinding('renamed', LABEL('factory')));
      await apply();
      expect(await labellers('renamed')).toEqual(['Wirasm']);

      // One that another event started has had no labellers to keep.
      await writePack(eventBinding('renamed', LABEL('factory')), OPENED);
      await apply();
      await writePack(
        eventBinding('renamed', LABEL('factory')),
        eventBinding('opened', LABEL('x'))
      );
      await apply();
      expect(await labellers('opened')).toEqual(['Wirasm']);
    });

    test('when the lists differ the user says, and with no list the output says who may start it', async () => {
      await writePack(INTAKE, MORE);
      const applied = await apply();
      expect(applied.events.open).toEqual([idOf(await owned('intake')), idOf(await owned('more'))]);
      await did('event', 'set', idOf(await owned('intake')), '--labellers', 'Wirasm');
      await did('event', 'set', idOf(await owned('more')), '--labellers', 'octo');

      await writePack(INTAKE, MORE, eventBinding('third', LABEL('third')));
      expect(await refusal()).toContain('--only third --force --labellers');
      const flags = applyArgs(WIDGETS, []).filter(flag => flag !== '--apply');
      expect((await archon(...flags)).status).toBe(1);
      const only = ['--only', 'third', '--force', '--labellers', 'Cole'];
      expect((await archon(...flags, ...only)).status).toBe(0);
      expect((await apply()).events.new).toHaveLength(1);
      expect(await labellers('third')).toEqual(['Cole']);
      expect(await labellers('more')).toEqual(['octo']);
    });
  });

  describe('which source a new binding goes to', () => {
    test('an existing one is used as it is, and two need --source once', async () => {
      await source('production');
      const before = await events();
      await writePack(INTAKE);
      expect((await apply('--dry-run')).events.sources).toMatchObject([
        { id: 'production', created: false, everySeconds: 300 },
      ]);
      await source('second');
      expect(await refusal()).toContain('production, second');
      expect(await refusal('--source', 'other')).toContain("'other'");
      await apply('--source', 'production');
      expect(await events()).toMatchObject(before);

      // The pack's others say where the next one goes.
      await writePack(INTAKE, OPENED);
      await apply();
      expect((await read(await owned('opened'))).sourceInstanceId).toBe('production');
    });

    test('a plugin named by path may already read the repository, so no second source is guessed', async () => {
      const module = join(root, 'plugin.ts');
      await writeFile(
        module,
        "export default () => ({ receive: async () => ({ status: 'rejected' }), observe: async () => ({}) });\n"
      );
      await source('own', module);
      await writePack(INTAKE);
      expect(await refusal()).toContain('own, or github for a new archon:github source');
      expect((await apply('--source', 'github')).events.sources).toMatchObject([
        { id: 'github', created: true },
      ]);
    });

    test('a source that cannot run the bindings refuses with its fix', async () => {
      const file = join(root, 'hook.json');
      await writeFile(
        file,
        JSON.stringify({
          ...{ version: 1, sourceInstanceId: 'hook', module: 'archon:github' },
          config: { version: 1, host: 'github.com', webhookSecretEnv: 'HOOK' },
        })
      );
      await mkdir(join(home, 'events', 'sources'), { recursive: true });
      await writeFile(join(home, 'events', 'sources', 'hook.json'), await readFile(file, 'utf8'));
      await writePack(INTAKE);
      expect(await refusal()).toContain('archon event source set hook --every');
    });
  });
});
