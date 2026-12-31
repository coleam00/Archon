// @archon-test-isolated
/**
 * One rule for every command: a relative path in a flag or an argument is read from `--cwd`,
 * and from the shell's directory without it. Each command runs through the CLI's own dispatch
 * from `shell`, with a `--cwd` that is itself relative and names `named`. `runRoute` cannot
 * show this: it moves the process into `--cwd`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import * as update from './commands/update';
import { captureCli } from './test-support/command';

const previous = process.cwd();
let root: string;
let shell: string;
let named: string;
let home: string;
/** A user the install knows, whom a fire needs before it reads its run config. */
let runAsUserId: string;

const cli = (...argv: string[]) =>
  captureCli(argv, { ARCHON_HOME: home, ARCHON_USER_ID: 'paths', WORKFLOW_ID: '' });

/** What a command printed, with a path inside a JSON string as the path it is on Windows too. */
const printed = ({ output }: { output: string }): string => output.replaceAll('\\\\', '\\');

function write(directory: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, name)), { recursive: true });
    writeFileSync(join(directory, name), content);
  }
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-relative-paths-')));
  shell = join(root, 'shell');
  named = join(root, 'named');
  home = join(root, 'home');
  mkdirSync(home);
  runAsUserId = (JSON.parse((await cli('trigger', 'whoami')).stdout) as { runAsUserId: string })
    .runAsUserId;
});

beforeEach(() => {
  mkdirSync(shell);
  mkdirSync(named);
  execFileSync('git', ['init', '-q', named]);
  process.chdir(shell);
});

afterEach(async () => {
  process.chdir(previous);
  for (const directory of [shell, named, join(home, 'triggers'), join(home, 'events')])
    await removeTempTree(directory);
});

afterAll(async () => {
  await removeTempTree(root);
});

const binding = (bindingId = 'by-hand'): string =>
  JSON.stringify({
    version: 1,
    sourceInstanceId: 'by-hand',
    binding: {
      bindingId,
      bindingRevision: null,
      hostId: 'host',
      runAsUserId,
      resource: 'next',
      overlap: 'queue',
      launch: {
        cwd: named,
        workflowName: 'next',
        inputs: {},
        isolation: { kind: 'in-place' },
      },
    },
  });

const PACK = {
  'src/.archon/workflows/kit/.pack/pack.yaml':
    'bindings:\n  sweep:\n    workflow: sweep\n    resource: next\n    overlap: queue\n    isolation: { kind: in-place }\n    schedule: { interval_seconds: 60 }\n',
  'src/.archon/workflows/kit/sweep/sweep.yaml':
    'name: sweep\ndescription: d\nnodes:\n  - id: a\n    bash: echo hi\n',
};
const BINDINGS = [
  ...['pack', 'bindings', 'kit', '--repo', 'git.example.com/acme/widgets'],
  ...['--host', 'host', '--run-as', 'someone'],
];
/** The event source the install has, for `event source set` to change. */
const SOURCE = {
  version: 1,
  sourceInstanceId: 'github',
  module: 'archon:github',
  config: { version: 1, host: 'github.com', webhookSecretEnv: 'HOOK' },
};
const BAD_CONFIG = { 'run.yaml': 'nonsense: 1\n' };
const readsBadConfig = "Unknown run config key 'nonsense'";

/**
 * The command, the files it reads and the relative path it names them by, and what it prints
 * only when it read them. Most are refused after the read, so no row starts or installs work.
 */
const READS: [
  string,
  { argv: string[]; files: () => Record<string, string>; path: string; read: string },
][] = [
  [
    'workflow run --config',
    {
      argv: [
        ...['workflow', 'run', '--workflow', 'none', '--project', 'none'],
        ...['--config', 'run.yaml'],
      ],
      files: () => BAD_CONFIG,
      path: 'run.yaml',
      read: readsBadConfig,
    },
  ],
  [
    'trigger fire --binding',
    {
      argv: ['trigger', 'fire', '--binding', 'b.json'],
      files: () => ({ 'b.json': binding().replace(runAsUserId, 'nobody-here') }),
      path: 'b.json',
      read: "unknown run-as user 'nobody-here'",
    },
  ],
  [
    'trigger fire --config',
    {
      argv: ['trigger', 'fire', '--binding', '<registered>', '--config', 'run.yaml'],
      files: () => BAD_CONFIG,
      path: 'run.yaml',
      read: readsBadConfig,
    },
  ],
  [
    'trigger fire --inputs',
    {
      argv: [
        ...['trigger', 'fire', '--binding', '<registered>'],
        ...['--inputs', 'in.json', '--input', 'change=1'],
      ],
      files: () => ({ 'in.json': '{"change":2}' }),
      path: 'in.json',
      read: "Input 'change' is given by both",
    },
  ],
  [
    'trigger schedule --binding',
    {
      argv: ['trigger', 'schedule', 'install', '--binding', 'b.json'],
      files: () => ({ 'b.json': binding() }),
      path: 'b.json',
      read: "Binding 'by-hand' is fire-only",
    },
  ],
  [
    'trigger add',
    {
      argv: ['trigger', 'add', 'b.json'],
      files: () => ({ 'b.json': binding() }),
      path: 'b.json',
      read: '"added"',
    },
  ],
  [
    'event add',
    {
      argv: ['event', 'add', 'b.json'],
      files: () => ({ 'b.json': binding() }),
      path: 'b.json',
      read: "No event source 'by-hand' is configured",
    },
  ],
  [
    'event source add',
    {
      argv: ['event', 'source', 'add', 'source.json'],
      files: () => ({ 'source.json': '{}' }),
      path: 'source.json',
      read: 'version: Invalid input',
    },
  ],
  [
    'event source set --config',
    {
      argv: ['event', 'source', 'set', 'github', '--config', 'config.json'],
      files: () => ({ 'config.json': JSON.stringify(SOURCE.config) }),
      path: 'config.json',
      read: 'Set event source github',
    },
  ],
  [
    'event move --from',
    {
      argv: ['event', 'move', '--dry-run', '--from', 'old.json'],
      files: () => ({ 'old.json': '{"version":1,"sources":"nonsense"}' }),
      path: 'old.json',
      read: 'sources: Invalid input',
    },
  ],
  [
    'validate workflows --workflow-source',
    {
      argv: ['validate', 'workflows', '--workflow-source', 'src'],
      files: () => PACK,
      path: 'src',
      read: '1 valid',
    },
  ],
  [
    'pack graph --workflow-source',
    {
      argv: ['pack', 'graph', 'kit', '--workflow-source', 'src'],
      files: () => PACK,
      path: 'src',
      read: "Pack 'kit': 1 stage(s)",
    },
  ],
  [
    'pack bindings --workflow-source',
    {
      argv: [...BINDINGS, '--workflow-source', 'src', '--out', 'out'],
      files: () => PACK,
      path: 'src',
      read: 'Wrote 1 binding file',
    },
  ],
  [
    'pack bindings --config',
    {
      argv: [...BINDINGS, '--config', 'run.yaml'],
      files: () => BAD_CONFIG,
      path: 'run.yaml',
      read: readsBadConfig,
    },
  ],
  [
    'skill add',
    {
      argv: ['skill', 'add', 'app'],
      files: () => ({ 'app/README.md': '' }),
      path: 'app',
      read: 'Done.',
    },
  ],
  [
    'an operation --data-file',
    {
      argv: ['workflow', 'answer', '--data-file', 'in.json'],
      files: () => ({ 'in.json': '{"ref":"ask:none"}' }),
      path: 'in.json',
      read: "Nothing has ref 'ask:none'",
    },
  ],
  [
    'forge --data-file',
    {
      argv: ['forge', 'resolve', '--data-file', 'in.json'],
      files: () => ({ 'in.json': '{}' }),
      path: 'in.json',
      read: 'remote: Invalid input',
    },
  ],
];

test.each(READS)('%s reads a relative path from --cwd', async (_name, row) => {
  const registered = join(root, 'registered.json');
  writeFileSync(registered, binding());
  write(home, { 'events/sources/github.json': JSON.stringify(SOURCE) });
  const argv = row.argv.map(word => (word === '<registered>' ? registered : word));

  write(named, row.files());
  expect(printed(await cli(...argv, '--cwd', '../named'))).toContain(row.read);

  rmSync(join(named, row.path), { recursive: true });
  write(shell, row.files());
  const missing = await cli(...argv, '--cwd', '../named');
  expect(missing.status).not.toBe(0);
  expect(printed(missing)).toContain(join(named, row.path));
  expect(printed(missing)).not.toContain(row.read);
});

test('pack bindings and skill export write a relative --out under --cwd', async () => {
  write(named, PACK);
  const cwd = ['--cwd', '../named'];
  const bindings = await cli(...BINDINGS, '--workflow-source', 'src', '--out', 'out', ...cwd);
  expect(bindings.status, bindings.output).toBe(0);
  expect(readdirSync(join(named, 'out'))).toHaveLength(1);
  const skill = await cli('skill', 'export', '--out', 'skills', ...cwd);
  expect(skill.status, skill.output).toBe(0);
  expect(existsSync(join(named, 'skills', 'archon-attention', 'SKILL.md'))).toBe(true);
  expect(readdirSync(shell)).toEqual([]);
});

test('update reads a relative --backup-dir and --workflow-source from --cwd', async () => {
  // Stopped where the update would start; `--dry-run` as well, so a real one could change nothing.
  const install = spyOn(update, 'updateInstall').mockRejectedValue(new Error('stopped'));
  try {
    const paths = ['--backup-dir', 'backups', '--workflow-source', 'src'];
    await cli('update', '--dry-run', ...paths, '--cwd', '../named');
    expect(install).toHaveBeenCalledTimes(1);
    expect(install.mock.calls[0]?.[0]).toMatchObject({
      backupDir: join(named, 'backups'),
      workflowSources: [join(named, 'src')],
    });
  } finally {
    install.mockRestore();
  }
});

test('pack bindings refuses a relative --out that --cwd places where files are active', async () => {
  write(named, PACK);
  mkdirSync(join(home, 'triggers'));
  // `~` starts an ordinary name here: a shell that means the home has expanded it.
  symlinkSync(join(home, 'triggers'), join(named, '~bindings'), 'junction');
  for (const [out, reason] of [
    ['../home/triggers', '--out cannot be the triggers directory'],
    ['~bindings', '--out cannot be the triggers directory'],
    ['../home/events/mine', 'where every file is registered at once'],
  ] as const) {
    const refused = await cli(...BINDINGS, '--out', out, '--cwd', '../named');
    expect(refused.status).toBe(1);
    expect(refused.output).toContain(reason);
  }
  expect(readdirSync(join(home, 'triggers'))).toEqual([]);
});

test('with a file of the same name in both, --cwd decides, and the shell without it', async () => {
  write(named, { 'b.json': binding('from-named') });
  write(shell, { 'b.json': binding('from-shell') });
  const added = () => readFileSync(join(home, 'triggers', 'b.json'), 'utf8');
  expect((await cli('trigger', 'add', 'b.json', '--cwd', '../named')).status).toBe(0);
  expect(added()).toContain('from-named');
  expect((await cli('trigger', 'add', 'b.json')).status).toBe(0);
  expect(added()).toContain('from-shell');
});
