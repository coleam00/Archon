// @archon-test-isolated
/**
 * A node's forge call refused by a rate limit is waited out and sent again, on the file
 * store too: the real CLI runs a workflow against a plugin that fixes its reset at the first
 * call and refuses every call before it, so neither startup nor an early resend can pass. The
 * host records the refused attempt and a notice on the run before it waits, through the store
 * the install selects. A script node's call, and an agent's call from its shell, are then
 * sent once more, no sooner than announced. An agent's shell does not wait past a minute. A
 * bash node's call that receives SIGTERM during the wait, as a node's timeout sends it,
 * answers with the refusal instead, and the run is told the wait ended.
 *
 * Only the script node's case runs on Windows. The agent cases stand in for Claude Code with a
 * shell-script binary and a `/bin/sh` agent shell, and the signal case needs a SIGTERM the
 * process can answer: Windows ends a process without one, as SIGKILL does on POSIX.
 */
import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GITHUB_APP_CREDENTIAL_KEYS, GITHUB_PAT_KEYS } from '@archon/core/utils/github-auth-mode';
import { trackTempRoots } from '@archon/paths/test-utils';

const track = trackTempRoots();
const cli = join(import.meta.dir, '..', 'cli.ts');
// The real CLI whose Claude provider runs a stand-in for Claude Code: the agent's shell runs
// ARCHON_TEST_AGENT_COMMAND with the environment the provider hands Claude Code.
const agentShellCli = join(import.meta.dir, 'fixtures', 'workflow-cli-with-agent-shell.ts');
const plugin = join(import.meta.dir, '../../../forge/src/fixtures/mutation-plugin.ts');

interface RunEvent {
  event_type: string;
  data: Record<string, unknown>;
}

interface LimitedRun {
  root: string;
  /** The reset the plugin fixed at the first call. */
  retryAt: string;
  /** When each call reached the plugin, in epoch ms. */
  arrivals: number[];
  events: RunEvent[];
}

/**
 * A project whose one workflow, `limited`, runs `node`, against a file-store home whose forge
 * plugin fixes a reset `resetInMs` after the first call and refuses every call before it as
 * rate limited. With `agentCommand`, an agent node's shell runs that command. Returns the
 * run's forge audits and notices, in order, once the workflow has run.
 */
async function runLimited(
  node: string,
  resetInMs: number,
  agentCommand?: string
): Promise<LimitedRun> {
  const root = track(await mkdtemp(join(tmpdir(), 'forge-limit-wait-')));
  const project = join(root, 'project');
  const home = join(root, 'home');
  const calls = join(root, 'calls');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  await mkdir(home, { recursive: true });
  const args = [plugin, '--mode', 'temporary', '--calls', calls, '--fail', '1']
    .concat(['--kind', 'rate_limited', '--reset-in', String(resetInMs)])
    .map(value => JSON.stringify(value));
  await writeFile(
    join(home, 'config.yaml'),
    `store: files\nforge:\n  scanPath: false\n  plugins:\n    - plugin: mutator\n      command: ${JSON.stringify(process.execPath)}\n      args: [${args.join(', ')}]\n`
  );
  await writeFile(
    join(project, '.archon', 'workflows', 'limited.yaml'),
    `name: limited
description: A node reads the forge under a rate limit
provider: claude
worktree:
  enabled: false
nodes:
${node.replaceAll('ROOT', root)}`
  );
  expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: project }).exitCode).toBe(0);
  // The provider lists Claude plugins before a session starts; an empty inventory keeps the
  // test off the host's Claude Code binary.
  const claude = join(root, 'claude');
  await writeFile(claude, "#!/bin/sh\necho '[]'\n");
  await chmod(claude, 0o755);
  const env = {
    ...process.env,
    ARCHON_HOME: home,
    DATABASE_URL: '',
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    ARCHON_AGENT_SHELL: '',
    ARCHON_TELEMETRY_DISABLED: '1',
    ARCHON_TEST_AGENT_SHELL: 'agent-shell-command',
    ARCHON_TEST_AGENT_COMMAND: agentCommand?.replaceAll('ROOT', root) ?? '',
    CLAUDE_BIN_PATH: claude,
    // The fixture plugin serves every call; no real GitHub credential reaches the CLI.
    ...Object.fromEntries(
      [...GITHUB_APP_CREDENTIAL_KEYS, ...GITHUB_PAT_KEYS].map(key => [key, ''])
    ),
  };
  const run = async (argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
    const child = Bun.spawn([process.execPath, agentCommand ? agentShellCli : cli, ...argv], {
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
  const runs = await run(['workflow', 'runs', '--json']);
  expect(runs.code, runs.stderr).toBe(0);
  const { runs: listed } = JSON.parse(runs.stdout) as { runs: { id: string; status: string }[] };
  expect(listed).toEqual([expect.objectContaining({ status: 'completed' })]);
  const got = await run(['workflow', 'get', listed[0].id, '--json', '--verbose', '--events']);
  expect(got.code, got.stderr).toBe(0);
  const events = (JSON.parse(got.stdout) as { events: RunEvent[] }).events.filter(event =>
    ['integration_operation', 'workflow_notice'].includes(event.event_type)
  );
  return {
    root,
    retryAt: await readFile(`${calls}.reset`, 'utf8'),
    arrivals: (await readFile(`${calls}.at`, 'utf8')).split('\n').filter(Boolean).map(Number),
    events,
  };
}

/** A case whose fixtures or behaviour exist only on POSIX hosts (see the file comment). */
const posixTest = test.skipIf(process.platform === 'win32');

const view = JSON.stringify({
  selector: { kind: 'number', ref: { repo: { host: 'forge.example', path: 'a/b' }, number: 42 } },
});

/**
 * The run was told of the wait before it began, and the one resend reached the forge no
 * sooner than the announced time, the reset plus two seconds, and was answered.
 */
function expectWaitedOut({ retryAt, arrivals, events }: LimitedRun, node: string): void {
  const resendAt = new Date(Date.parse(retryAt) + 2_000).toISOString();
  expect(events.map(event => event.event_type)).toEqual([
    'integration_operation',
    'workflow_notice',
    'integration_operation',
  ]);
  expect(events[0].data).toMatchObject({
    operation: 'pr.view',
    result: { ok: false, error: { kind: 'rate_limited', retryAt } },
    limitWait: { until: resendAt },
  });
  expect(events[1].data).toMatchObject({
    node,
    text: `Waiting on a forge rate limit (pr.view); archon forge sends it again at ${resendAt}.`,
  });
  expect(events[2].data).toMatchObject({ operation: 'pr.view', result: { ok: true } });
  expect(events[2].data.operationId).toBe(events[0].data.operationId);
  expect(arrivals).toHaveLength(2);
  expect(arrivals[1]).toBeGreaterThanOrEqual(Date.parse(resendAt));
}

test('on the file store, a rate-limited forge read is announced, waited out and sent again', async () => {
  const run = await runLimited(
    `  - id: read
    runtime: bun
    script: |
      import { forge } from 'archon:script';
      forge('pr.view', ${view});
`,
    2_000
  );
  expectWaitedOut(run, 'read');
}, 60_000);

posixTest(
  "an agent's own archon forge call is waited out and sent again after the reset",
  async () => {
    const run = await runLimited(
      `  - id: review
    prompt: Read the pull request.
`,
      2_000,
      `archon forge pr.view --data '${view}' > ROOT/answer.json`
    );
    expectWaitedOut(run, 'review');
    expect(JSON.parse(await readFile(join(run.root, 'answer.json'), 'utf8'))).toMatchObject({
      ok: true,
      result: { op: 'pr.view' },
    });
  },
  60_000
);

posixTest(
  "an agent's shell gets a reset past a minute as the refusal at once",
  async () => {
    const { root, retryAt, arrivals, events } = await runLimited(
      `  - id: review
    prompt: Read the pull request.
`,
      90_000,
      `archon forge pr.view --data '${view}' > ROOT/answer.json; echo $? > ROOT/exit`
    );
    expect((await readFile(join(root, 'exit'), 'utf8')).trim()).toBe('1');
    expect(JSON.parse(await readFile(join(root, 'answer.json'), 'utf8'))).toMatchObject({
      ok: false,
      error: { kind: 'rate_limited', retryAt },
    });
    expect(arrivals).toHaveLength(1);
    // No wait was announced: the one event is the refusal as the call's answer.
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ result: { ok: false } });
    expect(events[0].data.limitWait).toBeUndefined();
  },
  60_000
);

posixTest(
  'a termination signal during the wait answers the refusal and tells the run',
  async () => {
    // The signal, not the reset a minute ahead, ends this wait. The process stands for a node's
    // `archon forge` stopped by its timeout: once its stderr says it waits, it receives SIGTERM.
    const { root, retryAt, arrivals, events } = await runLimited(
      `  - id: read
    bash: |
      archon forge pr.view --data '${view}' > ROOT/answer.json 2> ROOT/answer.err &
      pid=$!
      for _ in $(seq 1 200); do grep -q 'sends it again' ROOT/answer.err && break; sleep 0.1; done
      kill -TERM "$pid"
      code=0
      wait "$pid" || code=$?
      echo "$code" > ROOT/exit
`,
      60_000
    );
    expect((await readFile(join(root, 'exit'), 'utf8')).trim()).toBe('1');
    expect(JSON.parse(await readFile(join(root, 'answer.json'), 'utf8'))).toMatchObject({
      ok: false,
      error: { kind: 'rate_limited', retryAt },
    });
    expect(arrivals).toHaveLength(1);
    expect(events.map(event => event.event_type)).toEqual([
      'integration_operation',
      'workflow_notice',
      'integration_operation',
      'workflow_notice',
    ]);
    expect(events[0].data).toMatchObject({ limitWait: { until: expect.any(String) } });
    // The call's last event is the refusal itself, not a resend's answer.
    expect(events[2].data).toMatchObject({
      operation: 'pr.view',
      result: { ok: false, error: { kind: 'rate_limited', retryAt } },
    });
    expect(events[2].data.limitWait).toBeUndefined();
    expect(events[2].data.operationId).toBe(events[0].data.operationId);
    expect(events[3].data).toMatchObject({
      node: 'read',
      text: 'The wait on a forge rate limit (pr.view) ended before the resend; archon forge did not send it again.',
    });
  },
  60_000
);
