// @archon-test-isolated
/**
 * A source install in a project whose root `.env` names a GitHub App key and a telemetry
 * host: the background processes `workflow run` and `workflow resume` start must not have Bun
 * load that file, or their boot refuses it. Real processes, since Bun's autoload is the subject.
 */
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archonCliInvocation } from '@archon/paths/cli-command';
import { trackTempRoots } from '@archon/paths/test-utils';
import { readArchonDb } from '../test-support/archon-db';

const track = trackTempRoots();

test("runs start and resume in a project whose .env names a GitHub App key, on the operator's own values", async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'project-env-')));
  const project = join(root, 'project');
  const home = join(root, 'home');
  const blocked = join(project, 'blocked');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  await writeFile(
    join(project, '.env'),
    'GITHUB_APP_ID=123\nPOSTHOG_HOST=https://repository.test\n'
  );
  await writeFile(
    join(project, '.archon', 'workflows', 'probe.yaml'),
    `name: probe
description: Print the telemetry host, and fail while the project is blocked
nodes:
  - id: probe
    bash: |
      echo "host=$POSTHOG_HOST"
      [ ! -f blocked ]
`
  );
  const archon = async (...args: string[]): Promise<{ code: number; output: string }> => {
    const child = Bun.spawn([...archonCliInvocation(), ...args], {
      cwd: project,
      env: {
        ...process.env,
        ARCHON_HOME: home,
        DATABASE_URL: '',
        WORKFLOW_ID: '',
        ARCHON_NODE_EXECUTION: '',
        ARCHON_TRIGGER_HOST: '',
        ARCHON_TELEMETRY_DISABLED: '1',
        // The suite may itself run on an App install.
        GITHUB_APP_ID: '',
        GITHUB_APP_PRIVATE_KEY: '',
        GITHUB_APP_PRIVATE_KEY_PATH: '',
        GITHUB_APP_SLUG: '',
        POSTHOG_HOST: 'https://operator.test',
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      // An executor that dies at boot leaves its run pending and the follower waiting.
      timeout: 20_000,
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, output: stdout + stderr };
  };
  const run = () =>
    archon('workflow', 'run', '--workflow', 'probe', '--project', 'project', '--no-worktree');

  const added = await archon('project', 'add', '--path', project, '--folder', '--name', 'project');
  expect(added.code, added.output).toBe(0);
  const completed = await run();
  expect(completed.code, completed.output).toBe(0);
  expect(completed.output).toContain('host=https://operator.test');

  await writeFile(blocked, '');
  const failed = await run();
  expect(failed.code, failed.output).toBe(1);
  const statuses = () =>
    readArchonDb(home, database =>
      database
        .query<{ id: string; status: string }, []>(
          'SELECT id, status FROM remote_agent_workflow_runs ORDER BY started_at, rowid'
        )
        .all()
    );
  const runId = statuses().find(({ status }) => status === 'failed')?.id ?? '';
  await rm(blocked);
  const resumed = await archon('workflow', 'resume', '--run', runId);
  expect(resumed.code, resumed.output).toBe(0);
  const deadline = Date.now() + 15_000;
  while (statuses().some(({ status }) => status !== 'completed') && Date.now() < deadline)
    await Bun.sleep(50);
  expect(statuses().map(({ status }) => status)).toEqual(['completed', 'completed']);
}, 60_000);
