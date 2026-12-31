// @archon-test-isolated
/**
 * The shared `.shared/*` lookup at its boundary: what live discovery reports for a pack
 * file, a run's capture reports the same way, and neither reads past the pack.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, rename, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import { readBundleIndex } from './defaults/bundle-inventory';
import { registerBuiltinProviders } from '@archon/providers/in-process';

registerBuiltinProviders();
const tempRoot = trackTempRoots();
// Captures freeze the home scope and this build's bundled packs; keep both empty here.
const shared = await mkdtemp(join(tmpdir(), 'archon-pack-files-'));
const originalHome = process.env.ARCHON_HOME;
process.env.ARCHON_HOME = join(shared, 'home');
const bundledRoot = join(shared, 'bundled');
for (const pack of await readBundleIndex())
  await mkdir(join(bundledRoot, pack), { recursive: true });
afterAll(async () => {
  if (originalHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalHome;
  await removeTempTree(shared);
});
const realPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({ ...realPaths, getBundledWorkflowsPath: () => bundledRoot }));

const { discoverWorkflows } = await import('./workflow-discovery');
type WorkflowSourceRoots = import('./workflow-source').WorkflowSourceRoots;
const {
  captureWorkflowSource,
  capturedSourceRoots,
  DEFAULT_WORKFLOW_SOURCE_CONFIG,
  liveSourceRoots,
} = await import('./workflow-source');
const { resolvePackagedCommand } = await import('./packaged-command');
const { entryKey } = await import('./workflow-source/manifest');
const { formatPackagedResourceReference, parsePackagedResourceReference } = await import(
  './packaged-workflow'
);

// Symlinks need privileges on Windows, and chmod has no effect there or as root.
const posixPermissions = process.platform !== 'win32' && process.getuid?.() !== 0;

const flow = (name: string, node: Record<string, unknown>) =>
  JSON.stringify({ name, description: 'Pack file fixture', nodes: [{ id: 'work', ...node }] });

/** A project with one pack, built from pack-relative files, plus a file outside it. */
async function project(files: Record<string, string>) {
  const cwd = tempRoot(await mkdtemp(join(tmpdir(), 'archon-pack-files-')));
  const pack = join(cwd, '.archon', 'workflows', 'pack');
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(pack, path)), { recursive: true });
    await writeFile(join(pack, path), text);
  }
  const outside = join(cwd, 'outside');
  await mkdir(outside, { recursive: true });
  const command = (workflow: string, name = 'check') =>
    parsePackagedResourceReference(
      formatPackagedResourceReference({ source: 'project', pack: 'pack', workflow }, name)
    )!;
  const live = liveSourceRoots(cwd, DEFAULT_WORKFLOW_SOURCE_CONFIG);
  const capture = async (commandFolder?: string) => {
    const captured = await captureWorkflowSource({
      sourceRoot: cwd,
      captureRoot: join(cwd, 'capture'),
      ...(commandFolder !== undefined
        ? { sourceConfig: { ...DEFAULT_WORKFLOW_SOURCE_CONFIG, command_folder: commandFolder } }
        : {}),
    });
    return { captured, roots: capturedSourceRoots(captured.anchor) };
  };
  const discover = (roots: WorkflowSourceRoots = live) =>
    discoverWorkflows(cwd, {
      loadDefaults: false,
      sourceRoots: roots,
    });
  return { cwd, pack, outside, command, live, capture, discover };
}

describe('the pack-file lookup never leaves the pack', () => {
  test.skipIf(!posixPermissions)(
    'a shared command or schema linked outside is refused live and left out of the capture',
    async () => {
      const fixture = await project({
        'commands-flow/commands-flow.yaml': flow('commands-flow', { command: 'check' }),
        'schema-flow/schema-flow.yaml': flow('schema-flow', {
          prompt: 'p',
          output_format: 'check',
        }),
        'inline/inline.yaml': flow('inline', { prompt: 'p' }),
        'own-flow/own-flow.yaml': flow('own-flow', { command: 'own' }),
        '.shared/commands/own.md': 'shared own prompt',
      });
      const { pack, outside } = fixture;
      await writeFile(join(outside, 'check.md'), 'outside prompt');
      await writeFile(join(outside, 'check.yaml'), 'type: object');
      await writeFile(join(outside, 'own.md'), 'linked own prompt');
      await mkdir(join(pack, '.shared', 'schemas'), { recursive: true });
      await symlink(join(outside, 'check.md'), join(pack, '.shared', 'commands', 'check.md'));
      await symlink(join(outside, 'check.yaml'), join(pack, '.shared', 'schemas', 'check.yaml'));
      // A workflow's own command may still link outside; only shared files are bounded.
      await mkdir(join(pack, 'own-flow', 'commands'));
      await symlink(join(outside, 'own.md'), join(pack, 'own-flow', 'commands', 'own.md'));
      const own = fixture.command('own-flow', 'own');
      expect(await resolvePackagedCommand(fixture.live, own)).toMatchObject({
        kind: 'found',
        content: 'linked own prompt',
      });

      const live = await resolvePackagedCommand(fixture.live, fixture.command('commands-flow'));
      expect(live).toMatchObject({
        kind: 'unreadable',
        message: expect.stringContaining('outside its pack'),
      });
      const liveDiscovery = await fixture.discover();
      expect(liveDiscovery.workflows.map(entry => entry.workflow.name).sort()).toEqual([
        'commands-flow',
        'inline',
        'own-flow',
      ]);
      expect(liveDiscovery.errors).toEqual([
        expect.objectContaining({
          filename: 'schema-flow.yaml',
          error: expect.stringContaining('outside its pack'),
        }),
      ]);

      const { captured, roots } = await fixture.capture();
      const capturedPack = join(captured.anchor.root, 'project', '.archon', 'workflows', 'pack');
      await expect(
        readFile(join(capturedPack, '.shared', 'commands', 'check.md'))
      ).rejects.toThrow();
      await expect(
        readFile(join(capturedPack, '.shared', 'schemas', 'check.yaml'))
      ).rejects.toThrow();
      expect(await resolvePackagedCommand(roots, fixture.command('commands-flow'))).toMatchObject({
        kind: 'unreadable',
        message: expect.stringContaining('outside its pack'),
      });
      const capturedDiscovery = await fixture.discover(roots);
      expect(capturedDiscovery.errors).toEqual([
        expect.objectContaining({
          filename: 'schema-flow.yaml',
          error: expect.stringContaining('outside its pack'),
        }),
      ]);
      expect(await resolvePackagedCommand(roots, own)).toMatchObject({
        kind: 'found',
        content: 'linked own prompt',
      });

      // A command folder that holds the whole `.archon` tree is walked by one job; the pack
      // boundary still decides what it copies.
      const wide = await fixture.capture('.archon');
      await expect(
        readFile(
          join(
            wide.captured.anchor.root,
            'project',
            '.archon',
            'workflows',
            'pack',
            '.shared',
            'schemas',
            'check.yaml'
          )
        )
      ).rejects.toThrow();
      expect((await fixture.discover(wide.roots)).errors).toEqual([
        expect.objectContaining({ error: expect.stringContaining('outside its pack') }),
      ]);
    }
  );

  test.skipIf(process.platform === 'win32')(
    'a symlinked pack folder still reads its own files',
    async () => {
      const cwd = tempRoot(await mkdtemp(join(tmpdir(), 'archon-pack-files-')));
      const real = join(cwd, 'real-pack');
      await mkdir(join(real, 'flow'), { recursive: true });
      await mkdir(join(real, '.shared', 'commands'), { recursive: true });
      await writeFile(join(real, 'flow', 'flow.yaml'), flow('flow', { command: 'check' }));
      await writeFile(join(real, '.shared', 'commands', 'check.md'), 'shared prompt\r\n');
      await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
      await symlink(real, join(cwd, '.archon', 'workflows', 'pack'), 'dir');
      const reference = parsePackagedResourceReference(
        formatPackagedResourceReference(
          { source: 'project', pack: 'pack', workflow: 'flow' },
          'check'
        )
      )!;
      expect(
        await resolvePackagedCommand(
          liveSourceRoots(cwd, DEFAULT_WORKFLOW_SOURCE_CONFIG),
          reference
        )
      ).toMatchObject({
        kind: 'found',
        content: 'shared prompt\n',
      });
    }
  );
});

test('a name matches a pack file only as spelled, on any volume, as the embedded records do', async () => {
  const fixture = await project({
    'flow/flow.yaml': flow('flow', { command: 'check' }),
    '.shared/commands/Check.md': 'differently cased prompt',
  });
  expect(await resolvePackagedCommand(fixture.live, fixture.command('flow'))).toMatchObject({
    kind: 'not_found',
  });
});

// Whether this volume answers a path spelled in another case, as macOS does by default.
const caseInsensitive = await (async () => {
  const probe = await mkdtemp(join(tmpdir(), 'archon-case-'));
  await writeFile(join(probe, 'a'), '');
  const answers = await readFile(join(probe, 'A')).then(
    () => true,
    () => false
  );
  await removeTempTree(probe);
  return answers;
})();

test.skipIf(!posixPermissions || !caseInsensitive)(
  'a broken link spelled in another case is no own command, live or captured',
  async () => {
    const fixture = await project({
      'flow/flow.yaml': flow('flow', { command: 'local' }),
      '.shared/commands/local.md': 'shared local prompt',
    });
    await mkdir(join(fixture.pack, 'flow', 'commands'));
    await symlink(
      join(fixture.pack, 'gone.md'),
      join(fixture.pack, 'flow', 'commands', 'Local.md')
    );
    const local = fixture.command('flow', 'local');
    const shared = { kind: 'found', content: 'shared local prompt' };
    expect(await resolvePackagedCommand(fixture.live, local)).toMatchObject(shared);
    const { roots } = await fixture.capture();
    expect(await resolvePackagedCommand(roots, local)).toMatchObject(shared);
  }
);

/** A source pack folder `kit` in a fresh git repository, with `files` written and added. */
/** A pack folder in git whose one workflow, in `workflow`, runs `command: check`. */
async function gitPack(files: Record<string, string>, workflow = 'flow') {
  const dir = tempRoot(await mkdtemp(join(tmpdir(), 'archon-git-pack-')));
  const manifest = {
    schemaVersion: 1,
    kind: 'workflow-pack',
    name: 'kit',
    description: 'd',
    entrypoints: { flow: `${workflow}/flow.yaml` },
  };
  for (const [path, text] of Object.entries({
    'archon-plugin.json': JSON.stringify(manifest),
    [`${workflow}/flow.yaml`]: flow('flow', { command: 'check' }),
    // A grouped workflow's group is declared, as the pack layout requires.
    ...(workflow.includes('/')
      ? { '.pack/pack.yaml': `groups: [${workflow.split('/')[0]}]\n` }
      : {}),
    ...files,
  })) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  const git = (...args: string[]) =>
    expect(Bun.spawnSync(['git', ...args], { cwd: dir }).exitCode).toBe(0);
  git('init', '-q');
  const check = parsePackagedResourceReference(
    formatPackagedResourceReference({ source: 'project', pack: 'kit', workflow }, 'check')
  )!;
  const captured = async () => {
    const capture = await captureWorkflowSource({
      sourceRoot: dir,
      captureRoot: join(tempRoot(await mkdtemp(join(tmpdir(), 'archon-git-cap-'))), 'capture'),
    });
    return resolvePackagedCommand(capturedSourceRoots(capture.anchor), check);
  };
  return {
    dir,
    git,
    live: () => resolvePackagedCommand(liveSourceRoots(dir, DEFAULT_WORKFLOW_SOURCE_CONFIG), check),
    captured,
  };
}

describe('a source pack in git freezes the lookup files live lookup picks', () => {
  test('an own prompt git ignores', async () => {
    const pack = await gitPack({
      '.gitignore': 'flow/commands/\n',
      'flow/commands/check.md': 'ignored own prompt',
      '.shared/commands/check.md': 'shared prompt',
    });
    const own = { kind: 'found', content: 'ignored own prompt' };
    expect(await pack.live()).toMatchObject(own);
    expect(await pack.captured()).toMatchObject(own);
  });

  test("a grouped workflow's own prompt git ignores (#7302)", async () => {
    const pack = await gitPack(
      {
        '.gitignore': 'flows/flow/commands/\n',
        'flows/flow/commands/check.md': 'ignored own prompt',
        '.shared/commands/check.md': 'shared prompt',
      },
      'flows/flow'
    );
    const own = { kind: 'found', content: 'ignored own prompt' };
    expect(await pack.live()).toMatchObject(own);
    expect(await pack.captured()).toMatchObject(own);
  });

  test.skipIf(!caseInsensitive)('an own prompt renamed in case since git listed it', async () => {
    const pack = await gitPack({
      'flow/commands/Check.md': 'own prompt',
      '.shared/commands/check.md': 'shared prompt',
    });
    pack.git('add', '-A');
    await rename(
      join(pack.dir, 'flow/commands/Check.md'),
      join(pack.dir, 'flow/commands/check.md')
    );
    const own = { kind: 'found', content: 'own prompt' };
    expect(await pack.live()).toMatchObject(own);
    expect(await pack.captured()).toMatchObject(own);
  });

  test.skipIf(!caseInsensitive || !posixPermissions)(
    'a shared link out of the pack, renamed in case since git listed it',
    async () => {
      const pack = await gitPack({});
      const outside = tempRoot(await mkdtemp(join(tmpdir(), 'archon-git-outside-')));
      await writeFile(join(outside, 'check.md'), 'outside prompt');
      await mkdir(join(pack.dir, '.shared/commands'), { recursive: true });
      await symlink(join(outside, 'check.md'), join(pack.dir, '.shared/commands/check.md'));
      pack.git('add', '-A');
      await rename(
        join(pack.dir, '.shared/commands/check.md'),
        join(pack.dir, '.shared/commands/Check.md')
      );
      expect(await pack.live()).toMatchObject({ kind: 'not_found' });
      expect(await pack.captured()).toMatchObject({ kind: 'not_found' });
    }
  );
});

describe('a broken pack file fails only what names it, live and captured', () => {
  test('a capture that left nothing out records nothing, so every version computes its key', async () => {
    const fixture = await project({
      'flow/flow.yaml': flow('flow', { command: 'check' }),
      '.shared/commands/check.md': 'shared prompt',
    });
    const { captured } = await fixture.capture();
    expect(Object.hasOwn(captured.manifest, 'unavailable_pack_files')).toBe(false);
  });

  test.skipIf(!posixPermissions)(
    'an unreadable schema folder, an unreadable or dangling own command, and the capture',
    async () => {
      const fixture = await project({
        'named/named.yaml': flow('named', { prompt: 'p', output_format: 'check' }),
        'inline/inline.yaml': flow('inline', { prompt: 'p' }),
        'blocked/blocked.yaml': flow('blocked', { command: 'check' }),
        'blocked/commands/check.md': 'own prompt',
        'dangling/dangling.yaml': flow('dangling', { command: 'check' }),
        'dangling-folder/dangling-folder.yaml': flow('dangling-folder', { command: 'check' }),
        '.shared/commands/check.md': 'shared prompt',
        '.shared/schemas/check.yaml': 'type: object',
      });
      const { pack } = fixture;
      await mkdir(join(pack, 'dangling', 'commands'));
      await symlink(join(pack, 'gone.md'), join(pack, 'dangling', 'commands', 'check.md'));
      await symlink(join(pack, 'gone'), join(pack, 'dangling-folder', 'commands'), 'dir');
      await chmod(join(pack, 'blocked', 'commands', 'check.md'), 0o000);
      await chmod(join(pack, '.shared', 'schemas'), 0o000);
      try {
        const expectScoped = async (roots: WorkflowSourceRoots) => {
          const { workflows, errors } = await fixture.discover(roots);
          expect(workflows.map(entry => entry.workflow.name).sort()).toEqual([
            'blocked',
            'dangling',
            'dangling-folder',
            'inline',
          ]);
          expect(errors.map(error => error.filename)).toEqual(['named.yaml']);
          // An own command that cannot be read stops the lookup; the shared prompt never answers.
          for (const workflow of ['blocked', 'dangling', 'dangling-folder']) {
            expect(await resolvePackagedCommand(roots, fixture.command(workflow))).toMatchObject({
              kind: 'unreadable',
              path: expect.stringContaining(join(workflow, 'commands')),
            });
          }
        };
        await expectScoped(fixture.live);
        // One unreadable file no longer stops the capture for the pack's other workflows.
        const { captured, roots } = await fixture.capture();
        await expectScoped(roots);
        // An older Archon drops the record when it parses the manifest, so the stored key it
        // recomputes differs and it refuses to resume this capture.
        const { unavailable_pack_files: recorded, ...older } = captured.manifest;
        expect(recorded?.length).toBeGreaterThan(0);
        expect(await entryKey(captured.anchor.root, older)).not.toBe(
          await entryKey(captured.anchor.root, captured.manifest)
        );
      } finally {
        await chmod(join(pack, '.shared', 'schemas'), 0o755);
        await chmod(join(pack, 'blocked', 'commands', 'check.md'), 0o644);
      }
    }
  );
});
