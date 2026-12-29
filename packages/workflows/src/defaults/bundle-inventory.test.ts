import { expect, test } from 'bun:test';
import { chmod, mkdtemp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { discoverScripts } from '../script-discovery';
import { yamlCountError } from '../workflow-discovery/pack-layout';
import {
  collectBundleSources,
  readBundleContent,
  readBundleIndex,
  readBundleRecords,
} from './bundle-inventory';

const track = trackTempRoots();

test('dereferences a linked workflow directory instead of silently omitting its runtime files', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-bundle-link-')));
  const target = join(root, 'authored-flow');
  const pack = join(root, 'workflows', 'selected');
  await mkdir(join(target, 'scripts'), { recursive: true });
  await mkdir(pack, { recursive: true });
  await writeFile(join(target, 'main.yaml'), 'name: main\n');
  await writeFile(join(target, 'scripts/run.ts'), 'console.log(1);\n');
  // A directory junction exercises Windows link traversal without administrator rights.
  await symlink(target, join(pack, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const selected = await collectBundleSources(join(root, 'workflows'), ['selected']);
  expect(selected.map(file => file.relativePath)).toEqual([
    'workflows/selected/linked/main.yaml',
    'workflows/selected/linked/scripts/run.ts',
  ]);
});

test('the index selects exact runtime files, shared documents and metric views, preserving authored paths and excluding fixtures and unindexed packs', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-bundle-index-')));
  const authored: Record<string, string> = {
    'workflows/selected/flow/main.yml': 'name: main\r\n',
    'workflows/selected/flow/commands/check.md': 'Check it.\r\n',
    'workflows/selected/flow/scripts/run.ts': 'console.log(1);\r\n',
    'workflows/selected/flow/scripts/helpers/tool.py': 'print(1)\n',
    'workflows/selected/.shared/nested/helper.js': 'export const value = 1;\n',
    'workflows/selected/.shared/__init__.py': '',
    'workflows/selected/.shared/policy/rule.md': 'Rule.\r\n',
    'workflows/selected/.shared/metric-views.json': '{"cards":[]}\n',
    'workflows/selected/flow/fixtures/clean.stubs.yaml': 'fixture: true\n',
    'workflows/selected/flow/README.md': 'documentation',
    'workflows/selected/README.md': 'Pack guide.\r\n',
    'workflows/selected/flow/scripts/helpers/deeper/ignored.ts': 'ignored',
    'workflows/selected/.shared/data.json': '{}',
    'workflows/selected/.shared/__pycache__/cached.pyc': 'bytecode',
    'workflows/unselected/broken/first.yaml': 'not even a valid pack',
    'workflows/unselected/broken/second.yaml': 'not inspected',
  };
  for (const [path, content] of Object.entries(authored)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const indexPath = join(root, 'index.json');
  await writeFile(indexPath, JSON.stringify({ packs: ['selected'] }));
  const selected = await collectBundleSources(
    join(root, 'workflows'),
    await readBundleIndex(indexPath)
  );
  expect(selected.map(file => file.relativePath).sort()).toEqual([
    'workflows/selected/.shared/__init__.py',
    'workflows/selected/.shared/metric-views.json',
    'workflows/selected/.shared/nested/helper.js',
    'workflows/selected/.shared/policy/rule.md',
    'workflows/selected/README.md',
    'workflows/selected/flow/commands/check.md',
    'workflows/selected/flow/main.yml',
    'workflows/selected/flow/scripts/helpers/tool.py',
    'workflows/selected/flow/scripts/run.ts',
  ]);
  for (const file of selected)
    expect(await readBundleContent(file)).toBe(authored[file.relativePath].replace(/\r\n/g, '\n'));
  await expect(collectBundleSources(join(root, 'workflows'), ['missing'])).rejects.toThrow(
    'Indexed bundle pack "missing" directory not found'
  );
  await writeFile(indexPath, JSON.stringify({ packs: ['selected', 'selected'] }));
  await expect(readBundleIndex(indexPath)).rejects.toThrow('Duplicate bundle pack');
  await writeFile(indexPath, JSON.stringify({ packs: ['../outside'] }));
  await expect(readBundleIndex(indexPath)).rejects.toThrow('Invalid bundle pack name');
});

test("a pack's shared script ships once and answers for each workflow without its own", async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-bundle-shared-script-')));
  await writeTree(root, {
    'workflows/kit/borrows/borrows.yaml': 'name: borrows\n',
    'workflows/kit/owns/owns.yaml': 'name: owns\n',
    'workflows/kit/owns/scripts/check.ts': 'console.log("own");\n',
    'workflows/kit/.shared/scripts/check.ts': 'console.log("shared");\n',
    'workflows/kit/.shared/helper.ts': 'export const value = 1;\n',
  });
  const { scriptPacks } = await readBundleRecords(
    await collectBundleSources(join(root, 'workflows'), ['kit'])
  );
  expect(scriptPacks.kit?.scripts).toEqual({
    '__archon_pack__bundled:kit:borrows::check': {
      path: '.shared/scripts/check.ts',
      runtime: 'bun',
    },
    '__archon_pack__bundled:kit:owns::check': { path: 'owns/scripts/check.ts', runtime: 'bun' },
  });
  expect(Object.keys(scriptPacks.kit?.files ?? {}).sort()).toEqual([
    '.shared/helper.ts',
    '.shared/scripts/check.ts',
    'owns/scripts/check.ts',
  ]);
});

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

test('a selected workflow folder without YAML fails generation', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-bundle-no-yaml-')));
  await writeTree(root, {
    'workflows/selected/flow/main.yaml': 'name: main\n',
    'workflows/selected/flow-renamed/commands/step.md': 'step',
  });
  await expect(collectBundleSources(join(root, 'workflows'), ['selected'])).rejects.toThrow(
    yamlCountError('selected/flow-renamed', 0).error
  );
});

test('a workflow folder with two YAML files fails with the discovery error', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-bundle-crowded-')));
  await writeTree(root, {
    'workflows/selected/crowded/one.yaml': 'name: one\n',
    'workflows/selected/crowded/two.yaml': 'name: two\n',
  });
  await expect(collectBundleSources(join(root, 'workflows'), ['selected'])).rejects.toThrow(
    yamlCountError('selected/crowded', 2).error
  );
});

test('a command path that live lookup cannot read fails generation instead of leaving the shared prompt to answer', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-bundle-command-dir-')));
  await writeTree(root, {
    'workflows/selected/flow/main.yaml': 'name: main\n',
    'workflows/selected/flow/commands/check.md/stray.txt': 'a directory, not a prompt',
    'workflows/selected/.shared/commands/check.md': 'shared prompt\n',
  });
  await expect(collectBundleSources(join(root, 'workflows'), ['selected'])).rejects.toThrow(
    'is not a file'
  );
});

test.each([
  [
    'a directory at a shared command path',
    '.shared/commands/check.md/stray.txt',
    'stray',
    'is not a file',
  ],
  ['an empty shared command', '.shared/commands/check.md', ' \n', 'is empty'],
  [
    'a named schema that is no JSON Schema',
    '.shared/schemas/bad.yaml',
    'type: nonsense\n',
    'not a usable JSON Schema',
  ],
])('generation refuses %s, as live lookup does', async (_case, path, content, message) => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-bundle-shared-')));
  await writeTree(root, {
    'workflows/selected/flow/main.yaml': 'name: main\n',
    [`workflows/selected/${path}`]: content,
  });
  await expect(collectBundleSources(join(root, 'workflows'), ['selected'])).rejects.toThrow(
    message
  );
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'generation refuses a shared file it cannot read instead of shipping other bytes',
  async () => {
    const root = track(await mkdtemp(join(tmpdir(), 'archon-bundle-unreadable-')));
    await writeTree(root, {
      'workflows/selected/flow/main.yaml': 'name: main\n',
      'workflows/selected/.shared/commands/check.md': 'shared prompt\n',
    });
    const file = join(root, 'workflows/selected/.shared/commands/check.md');
    await chmod(file, 0o000);
    try {
      await expect(collectBundleSources(join(root, 'workflows'), ['selected'])).rejects.toThrow(
        'check.md'
      );
    } finally {
      await chmod(file, 0o644);
    }
  }
);

test.skipIf(process.platform === 'win32')(
  'generation refuses a dangling own commands folder instead of shipping the shared prompt',
  async () => {
    const root = track(await mkdtemp(join(tmpdir(), 'archon-bundle-dangling-')));
    await writeTree(root, {
      'workflows/selected/flow/main.yaml': 'name: main\n',
      'workflows/selected/.shared/commands/check.md': 'shared prompt\n',
    });
    await symlink(join(root, 'gone'), join(root, 'workflows/selected/flow/commands'), 'dir');
    await expect(collectBundleSources(join(root, 'workflows'), ['selected'])).rejects.toThrow(
      'symlink whose target does not exist'
    );
  }
);

test.skipIf(process.platform === 'win32')(
  'generation ships a shared prompt linked within the pack once, as live lookup reads it',
  async () => {
    const root = track(await mkdtemp(join(tmpdir(), 'archon-bundle-inpack-')));
    await writeTree(root, {
      'workflows/selected/flow/main.yaml': 'name: main\n',
      'workflows/selected/.shared/docs/check.md': 'linked shared prompt\n',
    });
    await mkdir(join(root, 'workflows/selected/.shared/commands'), { recursive: true });
    await symlink(
      join(root, 'workflows/selected/.shared/docs/check.md'),
      join(root, 'workflows/selected/.shared/commands/check.md')
    );
    const files = await collectBundleSources(join(root, 'workflows'), ['selected']);
    const shipped = files.filter(file => file.relativePath.endsWith('.shared/commands/check.md'));
    expect(shipped.map(file => file.content)).toEqual(['linked shared prompt\n']);
  }
);

test('generation still ships a shared script from a folder spelled in another case', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-bundle-case-script-')));
  await writeTree(root, {
    'workflows/selected/flow/main.yaml': 'name: main\n',
    'workflows/selected/.SHARED/scripts/check.ts': 'export {};\n',
  });
  // Scripts keep the platform's directory lookup, as script discovery reads them live.
  const live = await readFile(join(root, 'workflows/selected/.shared/scripts/check.ts')).then(
    () => true,
    () => false
  );
  const files = await collectBundleSources(join(root, 'workflows'), ['selected']);
  expect(
    files.some(file => file.relativePath === 'workflows/selected/.shared/scripts/check.ts')
  ).toBe(live);
});

test('generation ships no shared prompt from a folder spelled in another case', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-bundle-case-')));
  await writeTree(root, {
    'workflows/selected/flow/main.yaml': 'name: main\n',
    'workflows/selected/.SHARED/commands/check.md': 'shared prompt\n',
  });
  const files = await collectBundleSources(join(root, 'workflows'), ['selected']);
  expect(files.map(file => file.relativePath)).toEqual(['workflows/selected/flow/main.yaml']);
});

test('discovery and bundle entry points infer the same runtimes', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-script-runtimes-')));
  await writeTree(root, {
    'kit/flow/main.yaml': 'name: main\n',
    'kit/flow/scripts/typescript.ts': 'export {};\n',
    'kit/flow/scripts/javascript.js': 'export {};\n',
    'kit/flow/scripts/python.py': 'print(1)\n',
    'kit/flow/scripts/ignored.txt': 'not a script\n',
  });
  const discovered = await discoverScripts(join(root, 'kit/flow/scripts'));
  const { scriptPacks } = await readBundleRecords(await collectBundleSources(root, ['kit']));
  const expected = { typescript: 'bun', javascript: 'bun', python: 'uv' } as const;
  expect(
    Object.fromEntries([...discovered].map(([name, script]) => [name, script.runtime]))
  ).toEqual(expected);
  expect(scriptPacks.kit?.scripts).toEqual({
    '__archon_pack__bundled:kit:flow::typescript': {
      path: 'flow/scripts/typescript.ts',
      runtime: 'bun',
    },
    '__archon_pack__bundled:kit:flow::javascript': {
      path: 'flow/scripts/javascript.js',
      runtime: 'bun',
    },
    '__archon_pack__bundled:kit:flow::python': { path: 'flow/scripts/python.py', runtime: 'uv' },
  });
});
