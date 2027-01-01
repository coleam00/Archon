import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { getTriggerHostPath } from '@archon/paths/archon-paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { addTriggerFile, changeTriggerFiles, removeTriggerFile } from './add-trigger-file';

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
    const file = await source('build-after-plan.json', '{"version":1}');
    await addTriggerFile(store, file);
    await writeFile(file, '{"version":2}');
    const placed = await addTriggerFile(store, file);

    expect(placed).toBe(join(triggers, 'build-after-plan.json'));
    expect(await readFile(placed, 'utf8')).toBe('{"version":2}');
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
        message: expect.stringContaining('Nothing was removed'),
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
