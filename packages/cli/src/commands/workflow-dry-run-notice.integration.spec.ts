// @archon-test-isolated
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishArchonCliCommand } from '@archon/paths/cli-command';
import { trackTempRoots } from '@archon/paths/test-utils';
import { dryRunResultSchema, formatDryRunTrace } from '@archon/workflows/dry-run';
import { captureWorkflowCommand } from '../test-support/command';
import { workflowDryRunCommand } from './workflow-run-owned';

const track = trackTempRoots();

test('a dry run lists the notices its scripts emit and records none', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'dry-run-notice-')));
  const project = join(root, 'project');
  const home = join(root, 'home');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  await mkdir(home);
  await writeFile(
    join(project, '.archon', 'workflows', 'say.yaml'),
    `name: say
description: Emit a notice from a script and from bash
nodes:
  - id: script-says
    runtime: bun
    script: |
      import { notice } from 'archon:script';
      const token = process.env.SCRATCH_TOKEN;
      notice('Merged 7 with ' + token, { kind: 'merged', by: token, [token]: 'key' });
      // Within a notice's limit as written, past it once each 9 is masked.
      notice(process.env.SHORT_KEY.repeat(40), {});
  - id: rounds
    depends_on: [script-says]
    loop_group:
      max_iterations: 1
      until_bash: 'true'
      nodes:
        - id: bash-says
          bash: archon workflow notice "Merged 8"
`
  );

  let stored: unknown;
  // The nodes call this checkout's CLI, as they do when its own process entry starts them.
  const secret = 'synthetic-notice-4353';
  const env: NodeJS.ProcessEnv = { SCRATCH_TOKEN: secret, SHORT_KEY: '9' };
  publishArchonCliCommand(env);
  const run = await captureWorkflowCommand(
    home,
    async host => {
      await workflowDryRunCommand(project, 'say', '', { execCode: true, json: true });
      stored = await host.deps.store.listWorkflowNoticeRows();
    },
    env
  );

  expect(run.status, run.output).toBe(0);
  const result = dryRunResultSchema.parse(JSON.parse(run.stdout));
  expect(result.outcome, run.output).toBe('completed');
  expect(result.trace.find(entry => entry.nodeId === 'bash-says')?.output).toBe(
    'Dry run: notice listed, not recorded (3 of 50 for this run).'
  );
  expect(result.notices).toEqual([
    {
      text: 'Merged 7 with [REDACTED]',
      labels: { kind: 'merged', by: '[REDACTED]', '[REDACTED]': 'key' },
      node: 'script-says',
    },
    { text: '[REDACTED]'.repeat(40), labels: {}, node: 'script-says' },
    { text: 'Merged 8', labels: {}, node: 'rounds.bash-says' },
  ]);
  expect(formatDryRunTrace(result)).toContain(
    'Notice (not sent) from script-says: Merged 7 with [REDACTED] [kind=merged] [by=[REDACTED]] [[REDACTED]=key]\n'
  );
  expect(run.output).not.toContain(secret);
  expect(stored).toEqual([]);
}, 30_000);
