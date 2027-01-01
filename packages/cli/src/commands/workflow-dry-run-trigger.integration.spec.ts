// @archon-test-isolated
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileAsync } from '@archon/git';
import { publishArchonCliCommand } from '@archon/paths/cli-command';
import { trackTempRoots } from '@archon/paths/test-utils';
import { dryRunResultSchema, formatDryRunTrace } from '@archon/workflows/dry-run';
import { resourceStartBindingIntentSchema } from '@archon/workflows/schemas/resource-start';
import { captureCli, captureWorkflowCommand } from '../test-support/command';
import { acceptance } from '../test-support/trigger-store-fixture';

const track = trackTempRoots();

const BINDING = {
  bindingId: 'by-hand',
  bindingRevision: null,
  hostId: 'host',
  runAsUserId: 'nobody',
  resource: 'next',
  overlap: 'queue',
  launch: {
    cwd: join(tmpdir(), 'no-such-project'),
    workflowName: 'next',
    inputs: {},
    isolation: { kind: 'in-place' },
  },
};

const FILES = {
  'rules/by-hand.json': JSON.stringify({
    version: 1,
    sourceInstanceId: 'by-hand',
    binding: BINDING,
  }),
  '.archon/workflows/kit/.pack/pack.yaml': 'inputs: {}\n',
  '.archon/workflows/kit/start/start.yaml': `name: start
description: Fires a rule by name from a script and a binding file from bash
nodes:
  - id: decide
    runtime: bun
    script: |
      import { emit, trigger } from 'archon:script';
      const { receiptId, disposition } = trigger.fire(
        { rule: 'sweep' },
        { change: 42, key: process.env.SCRATCH_TOKEN },
        { item: 'issue-42', deliveryId: 'sweep-42' }
      );
      emit({ simulated: receiptId.startsWith('dry-run-'), disposition });
  - id: by-file
    depends_on: [decide]
    bash: archon trigger fire --binding rules/by-hand.json --input change=43 --no-item
`,
  '.archon/workflows/kit/start/fixtures/fires.stubs.yaml': `fixture:
  reached: [decide, by-file]
  outputs: { decide: '{"simulated":true,"disposition":null}' }
exec-code: true
`,
  '.archon/workflows/missing/missing.yaml': `name: missing
description: Fires a binding file that is not there
nodes:
  - id: go
    bash: archon trigger fire --binding rules/nope.json
`,
};

test('code in a dry run or fixture fires rules that are listed and start nothing', async () => {
  const root = await realpath(track(await mkdtemp(join(tmpdir(), 'dry-run-trigger-'))));
  const project = join(root, 'project');
  const home = join(root, 'home');
  await mkdir(home);
  for (const [name, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(project, name)), { recursive: true });
    await writeFile(join(project, name), text);
  }
  const git = (...args: string[]) => execFileAsync('git', args, { cwd: project });
  await git('init', '-q', '-b', 'main');
  await git('add', '-A');
  await git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'start');

  // The nodes call this checkout's CLI, as they do when its own process entry starts them.
  const secret = 'synthetic-fire-4353';
  const env: NodeJS.ProcessEnv = {
    ARCHON_HOME: home,
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    SCRATCH_TOKEN: secret,
  };
  publishArchonCliCommand(env);
  const cli = (...args: string[]) => captureCli([...args, '--cwd', project], env);
  const installStarts = async (): Promise<unknown[]> => {
    let starts: unknown[] = [];
    const run = await captureWorkflowCommand(home, async host => {
      starts = await host.deps.store.listStartReceipts(10);
    });
    expect(run.status, run.output).toBe(0);
    return starts;
  };
  // The install already has a start with the delivery id the script gives.
  const seeded = await captureWorkflowCommand(home, async host => {
    await host.deps.store.acceptStartReceipt(
      acceptance(resourceStartBindingIntentSchema.parse(BINDING), 'sweep-42')
    );
  });
  expect(seeded.status, seeded.output).toBe(0);
  const before = await installStarts();
  expect(before).toHaveLength(1);

  const dryRun = await cli('workflow', 'dry-run', 'start', '--exec-code', '--json');
  expect(dryRun.status, dryRun.output).toBe(0);
  const result = dryRunResultSchema.parse(JSON.parse(dryRun.stdout));
  expect(result.outcome, dryRun.output).toBe('completed');
  const decided = result.trace.find(entry => entry.nodeId === 'decide')?.output;
  expect(JSON.parse(decided ?? '')).toEqual({ simulated: true, disposition: null });
  expect(result.fires).toEqual([
    {
      node: 'decide',
      target: { kind: 'rule', pack: 'kit', rule: 'sweep', project: null },
      inputs: { change: 42, key: '[REDACTED]' },
      item: { kind: 'key', key: 'issue-42' },
      deliveryId: 'sweep-42',
      priority: false,
      unchecked: expect.arrayContaining([
        expect.stringContaining('registered'),
        expect.stringContaining('project directory and the workflow exist'),
        expect.stringContaining('delivery id'),
      ]),
    },
    {
      node: 'by-file',
      target: { kind: 'file', file: join(project, 'rules', 'by-hand.json') },
      inputs: { change: '43' },
      item: { kind: 'none' },
      deliveryId: null,
      priority: false,
      unchecked: expect.arrayContaining([
        expect.stringContaining('run-as user'),
        // BINDING names a directory and a workflow that are not there.
        expect.stringContaining('project directory and the workflow exist'),
      ]),
    },
  ]);
  expect(dryRun.output).not.toContain(secret);
  const printed = formatDryRunTrace(result);
  expect(printed).toContain(
    'Fire (not sent) from decide: rule "kit/sweep", inputs {"change":42,"key":"[REDACTED]"}, item "issue-42", delivery id "sweep-42"\n  not checked: '
  );
  expect(printed).toContain(
    `Fire (not sent) from by-file: file ${JSON.stringify(join(project, 'rules', 'by-hand.json'))}, inputs {"change":"43"}, no item, no delivery id\n  not checked: `
  );

  const fixtures = await cli('workflow', 'test', 'start', '--json');
  expect(fixtures.status, fixtures.output).toBe(0);
  expect(JSON.parse(fixtures.stdout)).toMatchObject({ passed: 1, failed: 0 });

  const missing = await cli('workflow', 'dry-run', 'missing', '--exec-code', '--json');
  const failed = dryRunResultSchema.parse(JSON.parse(missing.stdout));
  expect(failed.fires).toEqual([]);
  expect(failed.trace[0]).toMatchObject({
    state: 'failed',
    reason: expect.stringContaining('nope.json'),
  });

  expect(await installStarts()).toEqual(before);
}, 60_000);
