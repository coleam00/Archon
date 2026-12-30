// @archon-test-isolated
/**
 * Detached node ownership across real processes. Each run is started by a CLI process
 * that hands it to a detached executor, its owner, so these cases prove what only
 * detaching shows: which process groups the owner and the cancelling controller signal,
 * and that the tree is gone afterwards. The controller (`workflow cancel`) runs in this
 * test process, which is already separate from the owner. The fixture entry names itself as
 * the CLI to re-enter, so the owner runs it too and logs its own signals. Termination logic
 * that needs no second process is proven in packages/workflows/src/node-processes.test.ts
 * and src/utils/owned-run-termination.test.ts.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { processHasExited, removeTempTree } from '@archon/paths/test-utils';
import { createFileWorkflowStore } from '@archon/workflows/file-store';
import { captureWorkflowCommand } from '../test-support/command';
import { firstJsonPayload, spyOnJsonStdout } from '../test-support/workflow-harness-output';

const posix = process.platform === 'win32' ? test.skip : test;
const exec = promisify(execFile);
const cli = join(import.meta.dir, 'fixtures/detached-node-cli.ts');
const worker = join(import.meta.dir, 'fixtures/detached-node-worker.ts');
/** Fixture roots, removed after all cases: the launched runs outlive a single test. */
const dirs: string[] = [];

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Detached CLI fixture did not reach expected state');
    await Bun.sleep(20);
  }
}

type FixtureMode = 'completed' | 'unreachable' | 'timeout' | 'live' | 'escaped-live';

function commandBody(kind: 'bash' | 'script', mode: FixtureMode, dir: string): string {
  const rootFile = join(dir, 'root');
  const completed = mode === 'completed' || mode === 'unreachable';
  // Ending the tree's keeper, found as the root's own child, leaves nothing to stop the job with.
  const orphan =
    mode === 'unreachable'
      ? `kill -9 $(ps -A -o pid= -o ppid= -o args= | awk -v me=$$ '$2 == me && /archon-keeper/ { print $1 }'); `
      : '';
  const role = completed || mode === 'escaped-live' ? 'grandchild' : 'child';
  const command = [process.execPath, worker, dir, role];
  const afterSpawn = completed ? 'c.unref();' : 'await c.exited;';
  const script = `require('fs').writeFileSync(${JSON.stringify(rootFile)}, String(process.pid)); const c = Bun.spawn(${JSON.stringify(command)}, {detached: ${mode === 'escaped-live'}, stdio: ${JSON.stringify(completed ? ['ignore', 'ignore', 'ignore'] : ['ignore', 'inherit', 'inherit'])}}); ${afterSpawn}`;
  const shell = `echo $$ > '${rootFile}'; ${command.map(arg => `'${arg}'`).join(' ')} ${completed ? '</dev/null >/dev/null 2>&1' : ''} & ${orphan}${completed ? 'exit 0' : 'wait'}`;
  return kind === 'bash'
    ? `bash: ${JSON.stringify(shell)}`
    : `runtime: bun\n    script: ${JSON.stringify(script)}`;
}

function workflowYaml(kind: 'bash' | 'script', mode: FixtureMode, dir: string): string {
  const active = `echo $$ > '${join(dir, 'active')}'; exec /bin/sleep 30`;
  return `name: test\ndescription: detached command ownership fixture\nnodes:\n  - id: wrapped\n    ${commandBody(kind, mode, dir)}\n${mode === 'timeout' ? '    timeout: 1200\n' : ''}${mode === 'completed' || mode === 'unreachable' ? `  - id: active\n    depends_on: [wrapped]\n    bash: ${JSON.stringify(active)}\n` : ''}`;
}

type Signal = { pid: number; signal: string | number };

async function launch(kind: 'bash' | 'script', mode: FixtureMode) {
  const dir = mkdtempSync(join(tmpdir(), 'archon-node-cli-'));
  dirs.push(dir);
  const home = join(dir, 'home');
  const project = join(dir, 'project');
  mkdirSync(home);
  mkdirSync(join(project, '.archon/workflows'), { recursive: true });
  writeFileSync(join(home, 'config.yaml'), 'store: files\n');
  writeFileSync(join(project, '.archon/workflows/test.yaml'), workflowYaml(kind, mode, dir));
  const env = {
    ...process.env,
    ARCHON_HOME: home,
    ARCHON_TELEMETRY_DISABLED: '1',
    DATABASE_URL: '',
    ARCHON_SPEC_SIGNAL_LOG: join(dir, 'signals'),
  };
  await exec(
    process.execPath,
    [cli, 'project', 'add', '--path', project, '--folder', '--name', 'project'],
    { env, timeout: 15000 }
  );
  const launched = await exec(
    process.execPath,
    [cli, 'workflow', 'run', '--workflow', 'test', '--project', 'project', '--no-follow', '--json'],
    { env, cwd: project, timeout: 15000 }
  );
  const receipt = JSON.parse(launched.stdout) as { ok: boolean; status: string; runId: string };
  expect(receipt).toMatchObject({ ok: true, status: 'admitted' });
  const store = await createFileWorkflowStore({ root: join(home, 'store') });
  const runId = receipt.runId;
  const pid = (role: string) => Number(readFileSync(join(dir, role), 'utf8'));
  /** Cancel from this process; returns the `--json` result and the signals it sent. */
  const cancel = async () => {
    let payload = '';
    let signals: Signal[] = [];
    const captured = await captureWorkflowCommand(home, async host => {
      const { operatorOperationCommand } = await import('../commands/operator-operations');
      const stdout = spyOnJsonStdout();
      const kill = spyOn(process, 'kill');
      try {
        expect(
          await operatorOperationCommand(host, 'runCancel', { run: runId }, true, process.env)
        ).toBe(0);
        payload = firstJsonPayload(stdout);
        signals = kill.mock.calls.map(([target, signal]) => ({
          pid: target,
          signal: signal ?? 'SIGTERM',
        }));
      } finally {
        kill.mockRestore();
        stdout.mockRestore();
      }
    });
    expect(captured.status).toBe(0);
    const printed = JSON.parse(payload) as { ok: boolean; runs?: { cleanupWarnings: string[] }[] };
    return {
      result: { ok: printed.ok, cleanupWarnings: printed.runs?.[0]?.cleanupWarnings },
      signals,
    };
  };
  /** Signals the detached owner sent, as logged by the fixture entry. */
  const ownerSignals = (): Signal[] => {
    expect(existsSync(join(dir, 'signals')), 'the owner runs the fixture entry').toBe(true);
    return readFileSync(join(dir, 'signals'), 'utf8')
      .split('\n')
      .filter(line => line !== '')
      .map(line => JSON.parse(line) as Signal);
  };
  const cleanup = async () => {
    if ((await store.getWorkflowRun(runId))?.status === 'running')
      await cancel().catch(() => undefined);
    for (const role of ['root', 'child', 'grandchild', 'active']) {
      if (existsSync(join(dir, role))) {
        const value = pid(role);
        if (!processHasExited(value)) process.kill(value, 'SIGKILL');
      }
    }
  };
  return { dir, runId, store, pid, cancel, ownerSignals, cleanup };
}

type Run = Awaited<ReturnType<typeof launch>>;
let runs: Record<'timeout' | 'live' | 'other' | 'escapedLive' | 'completed' | 'unreachable', Run>;

// Each launch costs a CLI start plus a detached owner start; start them together.
beforeAll(async () => {
  if (process.platform === 'win32') return;
  const [timeout, live, other, escapedLive, completed, unreachable] = await Promise.all([
    launch('bash', 'timeout'),
    launch('script', 'live'),
    launch('bash', 'live'),
    launch('script', 'escaped-live'),
    launch('bash', 'completed'),
    launch('bash', 'unreachable'),
  ]);
  runs = { timeout, live, other, escapedLive, completed, unreachable };
}, 30000);

afterAll(async () => {
  if (runs) for (const run of Object.values(runs)) await run.cleanup();
  for (const dir of dirs) await removeTempTree(dir);
});

posix(
  'a detached bash timeout ends the wrapper, child and grandchild',
  async () => {
    const run = runs.timeout;
    await until(async () => (await run.store.getWorkflowRun(run.runId))?.status === 'failed');
    for (const role of ['root', 'child', 'grandchild'])
      expect(processHasExited(run.pid(role))).toBe(true);
    const events = await run.store.listWorkflowEvents(run.runId);
    expect(
      events.some(
        event => event.event_type === 'node_failed' && event.data?.failure_kind === 'timeout'
      )
    ).toBe(true);
  },
  15000
);

posix(
  'detached live-node cancellation confirms all descendants gone and isolates another run',
  async () => {
    const { live: run, other } = runs;
    await until(
      () => existsSync(join(run.dir, 'grandchild')) && existsSync(join(other.dir, 'grandchild'))
    );
    const { result } = await run.cancel();
    expect(result.ok).toBe(true);
    // Every process of the tree was confirmed gone, so nothing is held.
    expect(result.cleanupWarnings).toEqual([]);
    for (const role of ['root', 'child', 'grandchild'])
      expect(processHasExited(run.pid(role))).toBe(true);
    expect((await run.store.getWorkflowRun(run.runId))?.status).toBe('cancelled');
    expect(processHasExited(other.pid('grandchild'))).toBe(false);
    expect((await other.store.getWorkflowRun(other.runId))?.status).toBe('running');
    const events = await run.store.listWorkflowEvents(run.runId);
    expect(events.some(event => event.event_type === 'workflow_failed')).toBe(false);
  },
  20000
);

posix(
  'escaped-live cancellation ends the root through its keeper, never the holder, and holds the run for it without PIDs',
  async () => {
    const run = runs.escapedLive;
    await until(() => existsSync(join(run.dir, 'grandchild')));
    const root = run.pid('root');
    const survivor = run.pid('grandchild');
    const { result, signals: controller } = await run.cancel();
    expect(result.ok).toBe(true);
    expect(processHasExited(survivor)).toBe(false);
    expect((await run.store.getWorkflowRun(run.runId))?.status).toBe('cancelled');
    const warning = result.cleanupWarnings?.join('\n') ?? '';
    expect(warning).toContain("of node wrapped still holds the node's output");
    expect(warning).toContain('it was not signalled');
    expect(warning).not.toContain(`PID ${String(survivor)}`);
    // The holder may still write the checkout: the run is held until an operator withdraws it.
    expect(warning).toContain(`archon hold withdraw --run ${run.runId}`);
    const [hold] = (await run.store.listHolds()).holds;
    expect(hold?.target).toEqual({ scope: 'run', runId: run.runId });
    const cancelled = (await run.store.listWorkflowEvents(run.runId)).find(
      event => event.event_type === 'workflow_cancelled'
    );
    expect(cancelled?.data?.cancel_reason).toBe('operator');
    expect(String(cancelled?.data?.reason)).toContain('a process outside process group');
    expect(processHasExited(root)).toBe(true);
    // The keeper signals from inside the root's group; Archon never signals the group id.
    const signals = [...run.ownerSignals(), ...controller];
    expect(signals.filter(signal => signal.pid === -root)).toEqual([]);
    expect(signals.filter(signal => Math.abs(signal.pid) === survivor)).toEqual([]);
  },
  15000
);

posix(
  'cancelling a run whose leftover group cannot be stopped holds it before recording the cancel',
  async () => {
    const run = runs.unreachable;
    await until(
      () => existsSync(join(run.dir, 'active')) && existsSync(join(run.dir, 'grandchild'))
    );
    const root = run.pid('root');
    const { result } = await run.cancel();
    expect(result.ok).toBe(true);
    expect(processHasExited(run.pid('grandchild'))).toBe(false);
    expect((await run.store.getWorkflowRun(run.runId))?.status).toBe('cancelled');
    const [hold] = (await run.store.listHolds()).holds;
    expect(hold?.target).toEqual({ scope: 'run', runId: run.runId });
    expect(hold?.reason).toContain(`process group ${String(root)}`);
  },
  15000
);

posix(
  'cancelling after a completed bash node stops its leftover through its keeper and holds nothing',
  async () => {
    const run = runs.completed;
    await until(
      async () =>
        existsSync(join(run.dir, 'active')) &&
        existsSync(join(run.dir, 'grandchild')) &&
        (await run.store.listWorkflowEvents(run.runId)).some(
          event => event.event_type === 'node_completed' && event.step_name === 'wrapped'
        )
    );
    const root = run.pid('root');
    const survivor = run.pid('grandchild');
    expect(processHasExited(root)).toBe(true);
    const { result, signals: controller } = await run.cancel();
    expect(result.ok).toBe(true);
    // The completed node's tree stayed the run's, so the stop reached its leftover too.
    expect(result.cleanupWarnings).toEqual([]);
    expect(processHasExited(survivor)).toBe(true);
    expect(processHasExited(run.pid('active'))).toBe(true);
    expect((await run.store.getWorkflowRun(run.runId))?.status).toBe('cancelled');
    expect((await run.store.listHolds()).holds).toEqual([]);
    const events = await run.store.listWorkflowEvents(run.runId);
    const cancelled = events.find(event => event.event_type === 'workflow_cancelled');
    expect(cancelled?.data?.cancel_reason).toBe('operator');
    expect(events.some(event => event.event_type === 'workflow_failed')).toBe(false);
    const signals = [...run.ownerSignals(), ...controller];
    expect(
      signals.filter(
        signal => signal.signal !== 0 && [root, survivor].includes(Math.abs(signal.pid))
      )
    ).toEqual([]);
  },
  20000
);
