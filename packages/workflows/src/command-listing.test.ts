// @archon-test-isolated
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { listCommands, resolveCommand } from './command-resolution';
import { discoverAvailableCommands } from './validator/commands';
import { DEFAULT_WORKFLOW_SOURCE_CONFIG, liveSourceRoots } from './workflow-source';

const root = await mkdtemp(join(tmpdir(), 'archon-command-listing-'));
const canDenyRead = process.platform !== 'win32' && process.getuid?.() !== 0;
const settings = { ...DEFAULT_WORKFLOW_SOURCE_CONFIG, command_folder: 'prompts' };

let count = 0;
let project: string;
let home: string;

beforeEach(async () => {
  project = join(root, String(++count), 'project');
  home = join(root, String(count), 'home');
  process.env.ARCHON_HOME = home;
  await write(join(project, '.archon/commands/shared.md'), 'project');
  await write(join(project, '.archon/commands/group/nested.md'), 'nested');
  await write(join(project, 'prompts/configured.md'), 'configured');
  await write(join(home, 'commands/shared.md'), 'home');
  await write(join(home, 'commands/personal.md'), 'personal');
});

afterAll(() => removeTempTree(root));

async function write(path: string, body: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
}

async function withUnreadable(folder: string, check: () => Promise<void>): Promise<void> {
  await chmod(folder, 0o000);
  try {
    await check();
  } finally {
    await chmod(folder, 0o755);
  }
}

describe('listCommands', () => {
  test('lists every folder in search order, and the first folder holding a name wins', async () => {
    const listing = await listCommands(liveSourceRoots(project, settings));
    expect(listing).toEqual({
      commands: [
        { name: 'nested', path: join('.archon/commands', 'group', 'nested.md') },
        { name: 'shared', path: join('.archon/commands', 'shared.md') },
        { name: 'configured', path: join('prompts', 'configured.md') },
        { name: 'personal', path: join('~/.archon/commands', 'personal.md') },
      ],
    });
    expect(await resolveCommand(liveSourceRoots(project, settings), 'shared')).toMatchObject({
      kind: 'found',
      content: 'project',
    });
  });

  test.skipIf(!canDenyRead)(
    'stops at an unreadable project folder, as a lookup of a later name does',
    async () => {
      await withUnreadable(join(project, 'prompts'), async () => {
        const listing = await listCommands(liveSourceRoots(project, settings));
        expect(listing.commands.map(({ name }) => name)).toEqual(['nested', 'shared']);
        expect(listing.unreadable).toMatchObject({ folder: 'prompts', scope: 'project' });
        expect((await resolveCommand(liveSourceRoots(project, settings), 'personal')).kind).toBe(
          'unreadable'
        );
        await expect(discoverAvailableCommands(liveSourceRoots(project, settings))).rejects.toThrow(
          'EACCES'
        );
      });
    }
  );

  test.skipIf(!canDenyRead)('an unreadable home folder keeps the project commands', async () => {
    await withUnreadable(join(home, 'commands'), async () => {
      const listing = await listCommands(liveSourceRoots(project, settings));
      expect(listing.unreadable).toMatchObject({ folder: '~/.archon/commands', scope: 'global' });
      expect(await discoverAvailableCommands(liveSourceRoots(project, settings))).toEqual([
        'configured',
        'nested',
        'shared',
      ]);
    });
  });
});
