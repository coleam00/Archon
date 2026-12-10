import { describe, expect, it } from 'bun:test';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { addTriggerFile, removeTriggerFile } from './add-trigger-file';

const tempRoot = trackTempRoots();

describe('addTriggerFile', () => {
  it('places the file under its own name, replacing an earlier one, and leaves no temp file', async () => {
    const root = tempRoot(await mkdtemp(join(tmpdir(), 'archon-trigger-add-')));
    const source = join(root, 'build-after-plan.json');
    const triggers = join(root, 'home', 'triggers');

    await writeFile(source, '{"version":1}');
    await addTriggerFile(source, triggers);
    await writeFile(source, '{"version":2}');
    const placed = await addTriggerFile(source, triggers);

    expect(placed).toBe(join(triggers, 'build-after-plan.json'));
    expect(await readFile(placed, 'utf8')).toBe('{"version":2}');
    expect(await readdir(triggers)).toEqual(['build-after-plan.json']);
  });

  it('refuses a name the engine would never read', async () => {
    const root = tempRoot(await mkdtemp(join(tmpdir(), 'archon-trigger-add-')));
    const source = join(root, 'binding.txt');
    await writeFile(source, '{}');

    await expect(addTriggerFile(source, join(root, 'triggers'))).rejects.toThrow(
      'does not end in .json'
    );
  });
});

describe('removeTriggerFile', () => {
  const file = (bindingId: string) => JSON.stringify({ version: 1, binding: { bindingId } });

  it('removes the one file with the binding id, whatever its name, and leaves the rest', async () => {
    const root = tempRoot(await mkdtemp(join(tmpdir(), 'archon-trigger-remove-')));
    await writeFile(join(root, 'a.json'), file('build-after-plan'));
    await writeFile(join(root, 'b.json'), file('other'));
    await writeFile(join(root, 'broken.json'), 'not json');

    expect(await removeTriggerFile('build-after-plan', root)).toBe(join(root, 'a.json'));
    expect((await readdir(root)).sort()).toEqual(['b.json', 'broken.json']);
  });

  it('refuses an id no file or two files have, removing nothing', async () => {
    const root = tempRoot(await mkdtemp(join(tmpdir(), 'archon-trigger-remove-')));
    await writeFile(join(root, 'a.json'), file('twice'));
    await writeFile(join(root, 'b.json'), file('twice'));

    await expect(removeTriggerFile('missing', root)).rejects.toThrow("binding id 'missing'");
    await expect(removeTriggerFile('twice', root)).rejects.toThrow('Nothing was removed');
    expect((await readdir(root)).sort()).toEqual(['a.json', 'b.json']);
  });
});
