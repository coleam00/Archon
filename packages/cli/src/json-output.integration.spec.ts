// @archon-test-isolated
/**
 * Every command that accepts `--json` prints JSON with it. The commands come from the help
 * entries and the flag guard, so one that starts to accept the flag fails here until it has a
 * case, or names the test that parses its output. The operator operations have their own proof:
 * their conformance surface (`test-support/operation-surface.ts`) always sends `--json`.
 */
import { afterAll, beforeAll, expect, it, spyOn } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { closeDatabase, resetDatabase } from '@archon/core/db/connection';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { getProjectStoragePaths } from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { declaredPaths } from './accepted-flags';
import { rejectFlags } from './dispatch-guards';
import { helpEntries } from './help';
import { captureCli } from './test-support/command';
// A fired or tried start is handed to this module's queue instead of a detached process.
import './test-support/in-process-executor';
import * as dataFile from './utils/data-file';

/** Commands whose success needs more than a scratch home, and the test that parses their JSON. */
const PARSED_ELSEWHERE: Readonly<Record<string, string>> = {
  doctor: 'commands/doctor-dispatch.test.ts',
  'plugin search': 'commands/plugin-search.test.ts',
  update: 'commands/update.test.ts',
};

/** One call that succeeds; the calls of a command run in the order of `CASES`. */
interface Case {
  argv: readonly string[];
  stdin?: unknown;
  /** Runs as a node of the seeded run that is still going. */
  inRun?: true;
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-json-output-')));
const project = join(root, 'project');
const saved = { ...process.env };
const runs = { ended: '', going: '' };
let receiptId = '';

/** Writes `contents` under the scratch root and returns its path. */
function file(name: string, contents: unknown): string {
  const path = join(root, name);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
  return path;
}

const TRIGGER = join(root, 'trigger.json');
const PROJECT_REPO = 'git.example.com/acme/web';
const EVENT_SOURCE = {
  version: 1,
  sourceInstanceId: 'github',
  module: 'archon:github',
  config: { version: 1, host: 'github.com' },
};
const EVENT_BINDING = {
  version: 1,
  pack: { key: 'pack', repository: 'github.com/acme/web', binding: 'intake' },
  binding: {
    bindingId: 'intake',
    hostId: 'host',
    runAsUserId: 'user',
    resource: 'one',
    overlap: 'queue',
    launch: { cwd: project, workflowName: 'probe', inputs: {}, isolation: { kind: 'default' } },
    selector: {
      kind: 'label.changed',
      actions: ['added'],
      repository: { host: 'github.com', path: 'acme/web' },
      predicates: [{ field: 'label.name', equals: 'factory' }],
    },
    inputMapping: {},
  },
};

/** The calls that prove each command, by its help entry's path. Built late: some name a seeded id. */
const CASES: Readonly<Record<string, () => Case[]>> = {
  metrics: () => [{ argv: ['metrics'] }],
  'home status': () => [{ argv: ['home', 'status'] }],
  'home backup-schedule': () => [
    { argv: ['home', 'backup-schedule', 'status'] },
    // The installed job's command, which has no help entry of its own.
    {
      argv: [
        ...['home', 'backup-schedule', 'run', '--to', join(root, 'backups')],
        ...['--keep', '1', '--schedule-id', 'nightly'],
      ],
    },
  ],
  'tracker sync': () => [{ argv: ['tracker', 'sync'] }],
  // Every forge operation is answered by one command, `forgeCommand`.
  forge: () => [{ argv: ['forge', 'metadata', '--data', '{"host":"github.com"}'] }],
  'project config': () => [{ argv: ['project', 'config', 'project'] }],
  'pack graph': () => [{ argv: ['pack', 'graph', 'fixture'] }],
  'pack bindings': () => [
    { argv: ['pack', 'bindings', 'fixture', '--repo', PROJECT_REPO, '--out', join(root, 'out')] },
  ],
  'workflow list': () => [{ argv: ['workflow', 'list'] }],
  'workflow dry-run': () => [{ argv: ['workflow', 'dry-run', 'probe', '--default-stubs'] }],
  'workflow try': () => [
    { argv: ['workflow', 'try', '--workflow', 'probe', '--project', 'project'] },
  ],
  'workflow status': () => [{ argv: ['workflow', 'status'] }],
  'workflow runs': () => [
    { argv: ['workflow', 'runs', '--item', 'issue-1'] },
    { argv: ['workflow', 'runs', '--item-of', runs.ended] },
  ],
  'workflow get': () => [{ argv: ['workflow', 'get', runs.ended] }],
  'workflow artifacts': () => [{ argv: ['workflow', 'artifacts', runs.ended] }],
  'workflow wait': () => [{ argv: ['workflow', 'wait', runs.ended] }],
  'workflow attention': () => [{ argv: ['workflow', 'attention'] }],
  'workflow wake': () => [
    { argv: ['workflow', 'wake'] },
    { argv: ['workflow', 'wake', 'schedule', 'status'] },
  ],
  'workflow items': () => [{ argv: ['workflow', 'items'] }],
  'workflow result': () => [
    { argv: ['workflow', 'result', runs.ended, '--project-of', runs.ended] },
  ],
  'workflow notice': () => [{ argv: ['workflow', 'notice', 'done'], inRun: true }],
  'workflow test': () => [{ argv: ['workflow', 'test'] }],
  'workflow types': () => [{ argv: ['workflow', 'types', 'fixture'] }],
  'script types': () => [{ argv: ['script', 'types', '--out', join(root, 'types.d.ts')] }],
  'script preload': () => [{ argv: ['script', 'preload', '--out', join(root, 'preload.ts')] }],
  'isolation cleanup schedule': () => [{ argv: ['isolation', 'cleanup', 'schedule', 'status'] }],
  'plugin check': () => [{ argv: ['plugin', 'check', join(root, 'plugin')] }],
  'plugin list': () => [{ argv: ['plugin', 'list'] }],
  'ai tier': () => [{ argv: ['ai', 'tier', 'list'] }],
  'ai alias': () => [{ argv: ['ai', 'alias', 'list'] }],
  'validate workflows': () => [{ argv: ['validate', 'workflows'] }],
  'validate commands': () => [{ argv: ['validate', 'commands'] }],
  'state put': () => [{ argv: ['state', 'put', 'doc', '--if-revision', '0'], stdin: { a: 1 } }],
  'state patch': () => [
    { argv: ['state', 'patch', 'doc'], stdin: { ops: [{ op: 'set', path: '/a', value: 2 }] } },
  ],
  'state get': () => [{ argv: ['state', 'get', 'doc'] }],
  'state log': () => [{ argv: ['state', 'log', 'doc'] }],
  'state list': () => [{ argv: ['state', 'list'] }],
  'state claim': () => [
    { argv: ['state', 'claim'], stdin: [{ name: 'doc', ifRevision: 2 }], inRun: true },
  ],
  'state delete': () => [{ argv: ['state', 'delete', 'doc'] }],
  'event source add': () => [
    { argv: ['event', 'source', 'add', file('source.json', EVENT_SOURCE)] },
  ],
  'event source set': () => [{ argv: ['event', 'source', 'set', 'github', '--no-observe'] }],
  'event add': () => [{ argv: ['event', 'add', file('intake.json', EVENT_BINDING)] }],
  'event set': () => [{ argv: ['event', 'set', 'intake', '--label', 'other'] }],
  'event remove': () => [{ argv: ['event', 'remove', 'intake'] }],
  'event source remove': () => [{ argv: ['event', 'source', 'remove', 'github'] }],
  'event move': () => [{ argv: ['event', 'move', '--dry-run'] }],
  'trigger add': () => [{ argv: ['trigger', 'add', TRIGGER] }],
  'trigger check': () => [{ argv: ['trigger', 'check'] }],
  'trigger schedule': () => [{ argv: ['trigger', 'schedule', 'status', '--binding', TRIGGER] }],
  'trigger fire': () => [{ argv: ['trigger', 'fire', '--binding', TRIGGER] }],
  'trigger list': () => [{ argv: ['trigger', 'list'] }],
  'start inspect': () => [{ argv: ['start', 'inspect', receiptId] }],
  'trigger drain': () => [{ argv: ['trigger', 'drain', '--host', 'host'] }],
  'trigger remove': () => [{ argv: ['trigger', 'remove', 'nightly'] }],
  'trigger set': () => {
    const nightly = JSON.parse(readFileSync(TRIGGER, 'utf8')) as { binding: object };
    const clock = { at: '08:00', days: 'daily', timeZone: 'UTC' };
    file('home/triggers/evening.json', {
      ...nightly,
      sourceInstanceId: 'evening',
      binding: { ...nightly.binding, bindingId: 'evening' },
      clock,
    });
    return [{ argv: ['trigger', 'set', 'evening', '--at', '18:00'] }];
  },
  'trigger whoami': () => [{ argv: ['trigger', 'whoami'] }],
};

/** Runs `argv` with `--json` in the project; its stdout parsed, one document per line. */
async function documents({ argv, stdin, inRun }: Case): Promise<unknown[]> {
  const input = spyOn(dataFile, 'readStdin').mockResolvedValue(JSON.stringify(stdin));
  try {
    const { status, stdout, stderr } = await captureCli([...argv, '--json', '--cwd', project], {
      WORKFLOW_ID: inRun ? runs.going : '',
      ARCHON_NODE_EXECUTION: inRun ? JSON.stringify({ runId: runs.going, path: 'node' }) : '',
    });
    expect(status, `${argv.join(' ')}: ${stdout}${stderr}`).toBe(0);
    try {
      return [JSON.parse(stdout)];
    } catch {
      return stdout
        .trimEnd()
        .split('\n')
        .map(line => JSON.parse(line) as unknown);
    }
  } finally {
    input.mockRestore();
  }
}

beforeAll(async () => {
  Object.assign(process.env, {
    ARCHON_HOME: join(root, 'home'),
    ARCHON_USER_ID: 'operator',
    ARCHON_TRIGGER_HOST: '',
    DATABASE_URL: '',
  });
  resetDatabase();
  file(
    'project/.archon/config.yaml',
    'defaults:\n  loadDefaultWorkflows: false\n  loadDefaultCommands: false\n'
  );
  const probe = `name: probe
description: d
nodes:
  - id: a
    bash: echo '{"level":"low"}'
    output_format:
      type: object
      properties: { level: { type: string } }
      required: [level]
`;
  const pack = 'project/.archon/workflows/fixture';
  file(`${pack}/probe/probe.yaml`, probe);
  file(
    `${pack}/probe/fixtures/ok.stubs.yaml`,
    'fixture:\n  expect: completed\na: { level: low }\n'
  );
  file(
    `${pack}/.pack/pack.yaml`,
    'bindings:\n  sweep:\n    workflow: probe\n    resource: sweep\n    overlap: queue\n    schedule: { interval_seconds: 60 }\n'
  );
  file('plugin/archon-plugin.json', {
    schemaVersion: 1,
    kind: 'workflow-pack',
    owner: 'acme',
    name: 'fixture',
    description: 'd',
    entrypoints: { probe: 'probe/probe.yaml' },
  });
  file('plugin/probe/probe.yaml', probe);
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['add', '.'],
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init'],
  ])
    expect(spawnSync('git', args, { cwd: project }).status).toBe(0);

  const [added] = await documents({ argv: ['project', 'add', '--path', project] });
  const [identity] = await documents({ argv: ['trigger', 'whoami'] });
  const { runAsUserId } = identity as { runAsUserId: string };
  file('trigger.json', {
    version: 1,
    sourceInstanceId: 'timer',
    binding: {
      bindingId: 'nightly',
      bindingRevision: '1',
      hostId: 'host',
      runAsUserId,
      resource: 'probe',
      overlap: 'queue',
      launch: { cwd: project, workflowName: 'probe', inputs: {}, isolation: { kind: 'in-place' } },
    },
  });
  const codebaseId = (added as { project: { id: string } }).project.id;
  const store = createWorkflowStore();
  const output = getProjectStoragePaths({ kind: 'repo', owner: '_local', repo: 'project' }).root;
  const create = async (): Promise<string> => {
    const run = await store.createWorkflowRun({
      workflow_name: 'probe',
      user_message: '',
      codebase_id: codebaseId,
      working_path: project,
      item_key: 'issue-1',
    });
    await store.updateWorkflowRun(run.id, { status: 'running', output_root: output });
    return run.id;
  };
  runs.ended = await create();
  await store.completeWorkflowRun(runs.ended, { duration_ms: 1 });
  runs.going = await create();
  await closeDatabase();
});

afterAll(async () => {
  await closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  await removeTempTree(root);
});

/** The help entry paths of the commands outside the operator table that accept `--json`. */
const accepting = helpEntries.flatMap(({ kind, command, subcommand }) => {
  if (kind !== 'command') return [];
  const entry = command === 'forge' ? command : [command, subcommand ?? []].flat().join(' ');
  const accepts = declaredPaths().some(
    path =>
      (path === entry || path.startsWith(`${entry} `)) &&
      rejectFlags(path.split(' '), { json: true }) === undefined
  );
  return accepts ? [entry] : [];
});

it('has a case, or the test that proves it, for every command that accepts --json', () => {
  expect([...Object.keys(CASES), ...Object.keys(PARSED_ELSEWHERE)].sort()).toEqual(
    [...new Set(accepting)].sort()
  );
});

it('a failure is reported on stdout with --json', async () => {
  const argv = ['plugin', 'check', 'nonsense', '--json', '--cwd', project];
  const { status, stdout, stderr } = await captureCli(argv);
  expect([status, stderr]).toEqual([1, '']);
  const error = expect.stringContaining('Invalid plugin "nonsense"');
  expect(JSON.parse(stdout)).toEqual({ ok: false, error });
});

for (const [argv, code, reason] of [
  [['metrics', '--project', 'nope'], 'unknown_project', 'No project matches'],
  [['workflow', 'test', 'nope'], 'no_fixtures', "No fixtures found for 'nope'"],
  [['workflow', 'types', 'nope'], 'unknown_workflow', "No pack or workflow 'nope'"],
  [['workflow', 'types', './nope'], 'unknown_workflow', "No file or directory at './nope'"],
  [['workflow', 'dry-run', 'nope'], 'unknown_workflow', "Workflow 'nope' not found"],
  [['start', 'inspect', 'nope'], 'unknown_start', 'No start and no start receipt'],
  [['trigger', 'remove', 'nope'], 'unknown_binding', 'No trigger file in'],
  [['pack', 'graph', 'nope'], 'unknown_pack', "No workflow pack 'nope'"],
] as const) {
  it(`${argv.join(' ')} is refused with exit 2, with and without --json`, async () => {
    const asJson = await captureCli([...argv, '--json', '--cwd', project]);
    expect([asJson.status, asJson.stderr]).toEqual([2, '']);
    const refusal = { code, message: expect.stringMatching(new RegExp(`^${reason}`)) };
    expect(JSON.parse(asJson.stdout)).toEqual({ ok: false, refusal });

    const asText = await captureCli([...argv, '--cwd', project]);
    expect(asText.status).toBe(2);
    expect(asText.stderr).toStartWith(`Error: ${reason}`);
  });
}

for (const [setting, config] of [
  ['tiers.small', 'tiers:\n  small: 5\n'],
  ['aliases', 'aliases: 5\n'],
  ['defaultAssistant', 'defaultAssistant: not-installed\n'],
] as const) {
  for (const list of ['tier', 'alias']) {
    it(`ai ${list} list names an unusable ${setting} in the format it was asked for`, async () => {
      const path = file(`broken-${setting}/config.yaml`, config);
      const argv = ['ai', list, 'list', '--cwd', project];
      const env = { ARCHON_HOME: dirname(path) };

      const asJson = await captureCli([...argv, '--json'], env);
      expect(asJson).toMatchObject({ status: 1, stderr: '' });
      const { ok, error } = JSON.parse(asJson.stdout) as { ok: boolean; error: string };
      expect(ok).toBe(false);
      expect(error).toContain(path);
      expect(error).toContain(`${setting}: `);

      const asText = await captureCli(argv, env);
      expect(asText).toMatchObject({ status: 1, stdout: '', stderr: `Error: ${error}\n` });
    });
  }
}

for (const [path, cases] of Object.entries(CASES))
  it(`${path} prints JSON`, async () => {
    for (const call of cases()) {
      const printed = await documents(call);
      if (path === 'trigger fire') receiptId = (printed[0] as { id: string }).id;
      for (const document of printed) expect(document).toBeObject();
    }
  });
