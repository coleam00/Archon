import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { getTriggerHostPath } from '@archon/paths/archon-paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { triggerConfigSchema } from '@archon/workflows/schemas/resource-start';
import {
  addTriggerFile,
  changeTriggerFiles,
  removeTriggerFile,
  setTriggerClock,
} from './add-trigger-file';

const tempRoot = trackTempRoots();
const store = { listQueuedStartsOffHosts: async () => [] };

const originalHome = process.env.ARCHON_HOME;
const originalTriggerHost = process.env.ARCHON_TRIGGER_HOST;
let root: string;
let triggers: string;

beforeEach(async () => {
  root = tempRoot(await mkdtemp(join(tmpdir(), 'archon-trigger-files-')));
  triggers = join(root, 'home', 'triggers');
  process.env.ARCHON_HOME = join(root, 'home');
  process.env.ARCHON_TRIGGER_HOST = '';
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalHome;
  if (originalTriggerHost === undefined) delete process.env.ARCHON_TRIGGER_HOST;
  else process.env.ARCHON_TRIGGER_HOST = originalTriggerHost;
});

/** A trigger file the loader reads, so its host counts. */
const trigger = (hostId: string, bindingId = 'proof') =>
  JSON.stringify({
    version: 1,
    sourceInstanceId: 'fire',
    binding: {
      bindingId,
      bindingRevision: null,
      hostId,
      runAsUserId: 'user',
      resource: 'proof:resource',
      overlap: 'queue',
      launch: {
        cwd: '/project',
        workflowName: 'proof',
        inputs: {},
        isolation: { kind: 'in-place' },
      },
    },
  });

/** A file outside the triggers directory, to place. */
const source = async (name: string, contents: string) => {
  const file = join(root, name);
  await writeFile(file, contents);
  return file;
};

/** A file no command recorded: placed by hand, or by an older Archon. */
const placedByHand = async (name: string, contents: string) => {
  await mkdir(triggers, { recursive: true });
  await writeFile(join(triggers, name), contents);
};

/** `trigger-host.json` as an Archon from before `fileHostIds` wrote it. */
const hostFileWithoutFileHosts = async () => {
  await mkdir(join(root, 'home'), { recursive: true });
  await writeFile(getTriggerHostPath(), JSON.stringify({ hostId: 'machine', adoptedHostIds: [] }));
};

const recorded = async () =>
  JSON.parse(await readFile(getTriggerHostPath(), 'utf8')) as {
    hostId: string;
    fileHostIds: string[];
  };

describe('addTriggerFile', () => {
  it('places the file under its own name, replacing an earlier one, and leaves no temp file', async () => {
    const file = await source('build-after-plan.json', trigger('host', 'first'));
    await addTriggerFile(store, file);
    await writeFile(file, trigger('host', 'second'));
    const placed = await addTriggerFile(store, file);

    expect(placed).toBe(join(triggers, 'build-after-plan.json'));
    expect(await readFile(placed, 'utf8')).toBe(trigger('host', 'second'));
    expect(await readdir(triggers)).toEqual(['build-after-plan.json']);
  });

  it('leaves a file that already holds the text as it is, so a clock rule keeps its start', async () => {
    const file = await source('report.json', trigger('host'));
    const placed = await addTriggerFile(store, file);
    const { ctimeMs, ino } = await stat(placed);
    await Bun.sleep(20);
    await addTriggerFile(store, file);
    expect(await stat(placed)).toMatchObject({ ctimeMs, ino });
  });

  it('refuses a name the engine would never read', async () => {
    const file = await source('binding.txt', '{}');
    await expect(addTriggerFile(store, file)).rejects.toThrow('does not end in .json');
  });

  it("creates trigger-host.json on a fresh home with the added file's host", async () => {
    await addTriggerFile(store, await source('stage.json', trigger('elsewhere')));
    expect(await recorded()).toMatchObject({ hostId: 'elsewhere', fileHostIds: ['elsewhere'] });
  });

  it('records the host of a file it replaces, when no earlier command had', async () => {
    await hostFileWithoutFileHosts();
    await placedByHand('stage.json', trigger('old'));
    await addTriggerFile(store, await source('stage.json', trigger('new')));
    expect((await recorded()).fileHostIds).toEqual(['old', 'new']);
  });
});

/** `trigger()` with the keys that say what starts it. */
const rule = (start: Record<string, unknown>, sourceInstanceId = 'fire', bindingId?: string) =>
  JSON.stringify({ ...JSON.parse(trigger('host', bindingId)), sourceInstanceId, ...start });

const clockAt = (at: string) => ({ clock: { at: [at], days: 'daily', timeZone: 'UTC' } });
const runEnded = (workflowName: unknown) => ({
  on: { runEnded: { workflowName, outcome: 'done' } },
});

describe('addTriggerFile and a file that does not read', () => {
  it.each([
    ['a clock time', rule(clockAt('25:99')), 'clock.at.0'],
    [
      'an attention interval',
      rule({ attention: { minIntervalSeconds: 'soon' } }),
      'attention.minIntervalSeconds',
    ],
    ['an on rule', rule(runEnded(5)), 'on.runEnded.workflowName'],
    ['text that is not JSON', '{"a":', 'is not readable JSON'],
  ])('refuses %s, naming the file it was given, and places nothing', async (_, text, problem) => {
    const file = await source('bad.json', text);
    const error = await addTriggerFile(store, file).then(
      () => undefined,
      (caught: unknown) => caught as Error
    );
    expect(error?.message).toContain(`Trigger file ${file} `);
    expect(error?.message).toContain(problem);
    expect(error?.message).not.toContain('trigger remove');
    expect(existsSync(join(root, 'home'))).toBe(false);
  });

  it('keeps the working rule of the same name', async () => {
    const file = await source('report.json', rule(clockAt('09:00')));
    const placed = await addTriggerFile(store, file);
    await writeFile(file, rule(clockAt('25:99')));

    await expect(addTriggerFile(store, file)).rejects.toThrow('clock.at.0');
    expect(await readFile(placed, 'utf8')).toBe(rule(clockAt('09:00')));
    expect(await readdir(triggers)).toEqual(['report.json']);
  });

  it.each([
    ['a fire-only binding', rule({})],
    ['a clock rule', rule(clockAt('09:00'))],
    ['an attention rule', rule({ attention: { minIntervalSeconds: 3600 } })],
    ['an on rule', rule(runEnded('proof'))],
    ['a schedule', rule({ schedule: { intervalSeconds: 60, runAtLoad: false } })],
  ])('places %s that reads, whether or not it can start yet', async (_, text) => {
    const placed = await addTriggerFile(store, await source('good.json', text));
    expect(await readFile(placed, 'utf8')).toBe(text);
  });

  it.each([
    ['on', runEnded('proof')],
    ['clock or attention', clockAt('09:00')],
  ])('refuses a sourceInstanceId another %s file has', async (_, start) => {
    const text = rule(start, 'shared');
    await addTriggerFile(store, await source('first.json', text));
    const second = await source('second.json', text);

    await expect(addTriggerFile(store, second)).rejects.toThrow(
      `Trigger file ${second} shares sourceInstanceId 'shared'`
    );
    expect(await readdir(triggers)).toEqual(['first.json']);
  });

  it('refuses an attention file with the sourceInstanceId of a clock file', async () => {
    await addTriggerFile(
      store,
      await source('clock.json', rule(clockAt('09:00'), 'shared', 'by-clock'))
    );
    const second = await source(
      'attention.json',
      rule({ attention: { minIntervalSeconds: 3600 } }, 'shared', 'by-attention')
    );

    await expect(addTriggerFile(store, second)).rejects.toThrow(
      `Trigger file ${second} shares sourceInstanceId 'shared'`
    );
    expect(await readdir(triggers)).toEqual(['clock.json']);
  });

  // One file on a volume that ignores case, two on one that does not.
  it('takes a name in another case as the file system does', async () => {
    const placed = await addTriggerFile(
      store,
      await source('report.json', rule(clockAt('09:00'), 'shared'))
    );
    const oneFile = existsSync(join(triggers, 'REPORT.json'));
    await mkdir(join(root, 'edited'));
    const edited = join(root, 'edited', 'REPORT.json');
    await writeFile(edited, rule(clockAt('10:00'), 'shared'));

    if (oneFile) {
      await addTriggerFile(store, edited);
      expect(await readFile(placed, 'utf8')).toBe(rule(clockAt('10:00'), 'shared'));
    } else {
      await expect(addTriggerFile(store, edited)).rejects.toThrow('shares sourceInstanceId');
    }
    expect(await readdir(triggers)).toHaveLength(1);
  });
});

describe('changeTriggerFiles', () => {
  it('chooses the host of a fresh home from every file it places, not the first', async () => {
    await changeTriggerFiles(store, {
      place: [
        { name: 'a.json', text: trigger('host-a', 'a') },
        { name: 'b.json', text: trigger('host-b', 'b') },
      ],
    });
    const { hostId, fileHostIds } = await recorded();
    expect(hostId).toBe(hostname());
    expect(fileHostIds.sort()).toEqual(['host-a', 'host-b']);
  });
});

describe('setTriggerClock', () => {
  it('sets a hand-written rule, and the same choice again leaves the file as it is', async () => {
    const placed = await addTriggerFile(store, await source('report.json', rule(clockAt('08:00'))));
    const set = () => setTriggerClock(store, 'proof', { at: '07:30' });
    expect(await set()).toMatchObject({ set: placed, clock: { timeZone: 'UTC' } });
    const saved = triggerConfigSchema.parse(JSON.parse(await readFile(placed, 'utf8')));
    expect(saved.clock?.at).toBe('07:30');
    const { ctimeMs, ino } = await stat(placed);
    await Bun.sleep(20);
    expect((await set()).clock.next).toContain('T07:30:00');
    expect(await stat(placed)).toMatchObject({ ctimeMs, ino });
  });

  it('refuses a rule without a clock, and changes nothing', async () => {
    const text = rule({ schedule: { intervalSeconds: 60, runAtLoad: false } });
    const placed = await addTriggerFile(store, await source('timer.json', text));
    await expect(setTriggerClock(store, 'proof', { at: '07:30' })).rejects.toMatchObject({
      refusal: { code: 'no_clock' },
    });
    expect(await readFile(placed, 'utf8')).toBe(text);
  });
});

describe('removeTriggerFile', () => {
  const file = (bindingId: string) => JSON.stringify({ version: 1, binding: { bindingId } });

  it('removes the one file with the binding id, whatever its name, and leaves the rest', async () => {
    await placedByHand('a.json', file('build-after-plan'));
    await placedByHand('b.json', file('other'));
    await placedByHand('broken.json', 'not json');

    expect(await removeTriggerFile(store, 'build-after-plan')).toBe(join(triggers, 'a.json'));
    expect((await readdir(triggers)).sort()).toEqual(['b.json', 'broken.json']);
  });

  it('refuses an id no file or two files have, removing nothing', async () => {
    await placedByHand('a.json', file('twice'));
    await placedByHand('b.json', file('twice'));

    await expect(removeTriggerFile(store, 'missing')).rejects.toMatchObject({
      refusal: { code: 'unknown_binding' },
    });
    await expect(removeTriggerFile(store, 'twice')).rejects.toMatchObject({
      refusal: {
        code: 'binding_ambiguous',
        message: expect.stringContaining('Nothing was changed'),
      },
    });
    expect((await readdir(triggers)).sort()).toEqual(['a.json', 'b.json']);
  });

  it('records the host of the only file naming it, when no earlier command had', async () => {
    await hostFileWithoutFileHosts();
    await placedByHand('stage.json', trigger('elsewhere'));
    await removeTriggerFile(store, 'proof');
    expect(await readdir(triggers)).toEqual([]);
    expect((await recorded()).fileHostIds).toEqual(['elsewhere']);
  });
});
