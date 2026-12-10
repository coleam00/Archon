// @archon-test-isolated
/**
 * A node's forge call refused by a rate limit is waited out and sent again, on the file
 * store too: the real CLI runs a workflow whose script reads the forge through `forge()`,
 * against a plugin that refuses the first call with a reset a few seconds ahead. The host
 * records the refused attempt and a notice on the run before it waits, through the store the
 * install selects, then sends the call once more and the run completes.
 */
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GITHUB_APP_CREDENTIAL_KEYS, GITHUB_PAT_KEYS } from '@archon/core/utils/github-auth-mode';
import { trackTempRoots } from '@archon/paths/test-utils';

const track = trackTempRoots();
const cli = join(import.meta.dir, '..', 'cli.ts');
const plugin = join(import.meta.dir, '../../../forge/src/fixtures/mutation-plugin.ts');

test('on the file store, a rate-limited forge read is announced, waited out and sent again', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'forge-limit-wait-')));
  const project = join(root, 'project');
  const home = join(root, 'home');
  const calls = join(root, 'calls');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  await mkdir(home, { recursive: true });
  // Whole seconds, as GitHub reports a reset; the host waits until it plus two seconds, or
  // two seconds from now when a slow boot let the reset pass first. The exact wait is pinned
  // with a fixed clock at the dispatch boundary (packages/forge/src/lifecycle.test.ts).
  const retryAt = new Date(Math.ceil(Date.now() / 1000) * 1000 + 2_000).toISOString();
  const args = [plugin, '--mode', 'temporary', '--calls', calls, '--fail', '1']
    .concat(['--kind', 'rate_limited', '--retry-at', retryAt])
    .map(value => JSON.stringify(value));
  await writeFile(
    join(home, 'config.yaml'),
    `store: files\nforge:\n  scanPath: false\n  plugins:\n    - plugin: mutator\n      command: ${JSON.stringify(process.execPath)}\n      args: [${args.join(', ')}]\n`
  );
  await writeFile(
    join(project, '.archon', 'workflows', 'limited.yaml'),
    `name: limited
description: A script reads the forge under a rate limit
worktree:
  enabled: false
nodes:
  - id: read
    runtime: bun
    script: |
      import { forge } from 'archon:script';
      forge('pr.view', { selector: { kind: 'number', ref: { repo: { host: 'forge.example', path: 'a/b' }, number: 42 } } });
`
  );
  expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: project }).exitCode).toBe(0);
  const env = {
    ...process.env,
    ARCHON_HOME: home,
    DATABASE_URL: '',
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    ARCHON_TELEMETRY_DISABLED: '1',
    // The fixture plugin serves every call; no real GitHub credential reaches the CLI.
    ...Object.fromEntries(
      [...GITHUB_APP_CREDENTIAL_KEYS, ...GITHUB_PAT_KEYS].map(key => [key, ''])
    ),
  };
  const run = async (argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
    const child = Bun.spawn([process.execPath, cli, ...argv], {
      cwd: project,
      env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  };

  const started = await run(['workflow', 'run', 'limited', '--folder']);
  expect(started.code, started.stdout + started.stderr).toBe(0);
  // The plugin saw the refused call and the one sent after the reset.
  expect((await readFile(calls, 'utf8')).split('\n').filter(Boolean)).toHaveLength(2);

  const runs = await run(['workflow', 'runs', '--json']);
  expect(runs.code, runs.stderr).toBe(0);
  const { runs: listed } = JSON.parse(runs.stdout) as { runs: { id: string; status: string }[] };
  expect(listed).toEqual([expect.objectContaining({ status: 'completed' })]);
  const got = await run(['workflow', 'get', listed[0].id, '--json', '--verbose', '--events']);
  expect(got.code, got.stderr).toBe(0);
  const events = (
    JSON.parse(got.stdout) as { events: { event_type: string; data: Record<string, unknown> }[] }
  ).events.filter(event => ['integration_operation', 'workflow_notice'].includes(event.event_type));
  // Before the wait, the refused attempt and the notice; after it, the resend's answer.
  expect(events.map(event => event.event_type)).toEqual([
    'integration_operation',
    'workflow_notice',
    'integration_operation',
  ]);
  expect(events[0].data).toMatchObject({
    operation: 'pr.view',
    result: { ok: false, error: { kind: 'rate_limited', retryAt } },
  });
  // Never before the reset plus its margin, and never the minutes-long no-reset backoff.
  const until = String((events[0].data.limitWait as Record<string, unknown> | undefined)?.until);
  const resendAt = Date.parse(retryAt) + 2_000;
  expect(Date.parse(until)).toBeGreaterThanOrEqual(resendAt);
  expect(Date.parse(until)).toBeLessThan(resendAt + 60_000);
  expect(events[1].data).toMatchObject({
    node: 'read',
    text: `Waiting on a forge rate limit (pr.view); archon forge sends it again at ${until}.`,
  });
  expect(events[2].data).toMatchObject({ operation: 'pr.view', result: { ok: true } });
  expect(events[2].data.operationId).toBe(events[0].data.operationId);
}, 60_000);
