// @archon-test-isolated
/**
 * The end of a run ends what its bash nodes left running, and holds the run when that cannot
 * be confirmed gone, before the run's terminal write. Driven through the real executor and
 * the in-memory store with a minimal workflow; the leftover is a `sleep` the node starts.
 */
import { makeDeps, makePlatform } from './child-runs/test-utils';
import { InMemoryStore } from './child-runs/test-store';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync } from 'fs';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import { join } from 'path';
import { hostname, tmpdir } from 'os';
import { executeWorkflow } from './executor';
import { discoverWorkflows } from './workflow-discovery';
import type { Hold } from './schemas/hold';
import { recordNodeProcessTrees } from './subprocess';

let cwd: string;
const originalArchonHome = process.env.ARCHON_HOME;
const leftovers: number[] = [];

beforeEach(async () => {
  cwd = join(tmpdir(), `run-tree-end-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
  process.env.ARCHON_HOME = join(cwd, 'home');
});

afterEach(async () => {
  // Only the pids these tests started, by the number each node printed.
  for (const pid of leftovers.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  await removeTempTree(cwd);
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A store that records each run hold and terminal write in the order they commit. */
function recordingStore(): { store: InMemoryStore; order: string[]; holds: Hold[] } {
  const store = new InMemoryStore();
  const order: string[] = [];
  const holds: Hold[] = [];
  const complete = store.completeWorkflowRun;
  const fail = store.failWorkflowRun;
  store.completeWorkflowRun = async (...args) => {
    order.push('completed');
    return complete(...args);
  };
  const cancel = store.cancelWorkflowRun;
  store.cancelWorkflowRun = async (...args) => {
    order.push('cancelled');
    return cancel(...args);
  };
  store.failWorkflowRun = async (...args) => {
    order.push('failed');
    return fail(...args);
  };
  store.setRunHold = async (runId, reason) => {
    order.push('held');
    const hold: Hold = {
      id: 'set',
      target: { scope: 'run', runId },
      setBy: 'engine',
      setAt: new Date().toISOString(),
      reason,
      setId: 'set',
      until: null,
    };
    holds.push(hold);
    return hold;
  };
  store.listHolds = async () => ({ holds, allows: [] });
  return { store, order, holds };
}

async function run(store: InMemoryStore, bash: string, then = '', platform = makePlatform()) {
  await writeFile(
    join(cwd, '.archon', 'workflows', 'leftover.yaml'),
    `name: leftover\ndescription: leaves a process running\nnodes:\n  - id: start\n    bash: |\n${bash
      .split('\n')
      .map(line => `      ${line}`)
      .join('\n')}\n${then}`
  );
  const found = await discoverWorkflows(cwd, { loadDefaults: false });
  const workflow = found.workflows.find(w => w.workflow.name === 'leftover')?.workflow;
  if (!workflow) throw new Error(JSON.stringify(found.errors));
  const result = await executeWorkflow(
    makeDeps(store),
    platform,
    'conv-plat',
    cwd,
    workflow,
    'goal',
    { conversationId: 'conv-db' },
    { baseBranch: 'main' }
  );
  const output = store.events.find(
    event => event.event_type === 'node_completed' && event.step_name === 'start'
  )?.data?.node_output;
  const pid = Number(String(output).trim());
  // Empty output reads as 0, and a kill of pid 0 ends this whole process group.
  if (Number.isInteger(pid) && pid > 0) leftovers.push(pid);
  return { result, pid };
}

/** The pids the `start` nodes of every run printed. */
function pidsOf(store: InMemoryStore): number[] {
  return store.events
    .filter(event => event.event_type === 'node_completed' && event.step_name === 'start')
    .map(event => Number(String(event.data?.node_output).trim()))
    .filter(pid => Number.isInteger(pid) && pid > 0);
}

const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

// A leftover detaches its output, so the node ends while it still runs.
const SLEEPER = 'sleep 300 >/dev/null 2>&1 &\necho $!';
// The node also ends its tree's keeper, found as its own child by the keeper's name, so the
// leftover can no longer be stopped through it: the survivor the run's end cannot confirm.
const UNREACHABLE = `${SLEEPER}\nkill -9 $(ps -A -o pid= -o ppid= -o args= | awk -v me=$$ '$2 == me && /archon-keeper/ { print $1 }')`;

describe.skipIf(process.platform === 'win32')("a run's end and its nodes' leftovers", () => {
  it('stops and confirms gone what a completed run left, and holds nothing', async () => {
    const { store, order } = recordingStore();
    const { result, pid } = await run(store, SLEEPER);

    expect(result.success).toBe(true);
    expect(alive(pid)).toBe(false);
    expect(order).toEqual(['completed']);
  });

  it('holds a completed run whose leftover it cannot stop, before the completion', async () => {
    const { store, order, holds } = recordingStore();
    const { result, pid } = await run(store, UNREACHABLE);

    expect(result.success).toBe(true);
    expect(alive(pid)).toBe(true);
    expect(order).toEqual(['held', 'completed']);
    const runId = result.workflowRunId ?? '';
    expect(holds[0]?.target).toEqual({ scope: 'run', runId });
    expect(holds[0]?.reason).toContain(`Run ${runId}`);
    expect(holds[0]?.reason).toContain('archon hold withdraw --run');
  });

  it('holds a failed run whose leftover it cannot stop, before the failure', async () => {
    const { store, order } = recordingStore();
    const { result } = await run(
      store,
      UNREACHABLE,
      '  - id: fails\n    depends_on: [start]\n    bash: exit 3\n'
    );

    expect(result.success).toBe(false);
    expect(order.slice(0, 2)).toEqual(['held', 'failed']);
  });

  // The slots a sub-run works on are its parent's, so what it left keeps those too.
  it('holds a completed run whose sub-run is held', async () => {
    const { store, order, holds } = recordingStore();
    await run(store, UNREACHABLE);
    const child = await readFile(join(cwd, '.archon', 'workflows', 'leftover.yaml'), 'utf8');
    await writeFile(
      join(cwd, '.archon', 'workflows', 'below.yaml'),
      child.replace('name: leftover', 'name: below')
    );
    order.length = holds.length = 0;
    const { result } = await run(store, 'true', '  - id: sub\n    workflow: below\n');

    expect(result.success).toBe(true);
    expect(order).toEqual(['held', 'completed', 'held', 'completed']);
    const [below, above] = holds;
    if (below?.target.scope !== 'run') throw new Error('The sub-run was not held');
    leftovers.push(...pidsOf(store));
    expect(above?.target).toEqual({ scope: 'run', runId: result.workflowRunId ?? '' });
    expect(above?.reason).toContain(`sub-run ${below.target.runId}`);
  });

  // The holder leaves the node's process group but keeps its output, so killing the node's tree
  // does not end it. A run's owner records its trees, as `archon serve` and the CLI do.
  it.each(['timeout', 'cancel'] as const)(
    'holds a run whose node was killed by its end (%s) while a process outside its tree holds its output',
    async mode => {
      const { store, order, holds } = recordingStore();
      const trees = recordNodeProcessTrees();
      const ready = join(cwd, 'holder');
      const escape = `const c = Bun.spawn(['/bin/sleep', '300'], {detached: true, stdio: ['ignore', 'inherit', 'inherit']}); require('fs').writeFileSync(${JSON.stringify(ready)}, String(c.pid)); process.exit(0);`;
      const bash = `'${process.execPath}' -e ${quoted(escape)}\n${mode !== 'timeout' ? `mv '${ready}' '${ready}.up'\n` : ''}sleep 300`;
      try {
        const running = run(store, bash, mode === 'timeout' ? '    timeout: 2000\n' : '');
        if (mode !== 'timeout') {
          while (!existsSync(`${ready}.up`)) await Bun.sleep(20);
          const [started] = store.runs.values();
          await store.requestRunStop(started?.id ?? '', {
            at: new Date().toISOString(),
            by: null,
          });
        }
        const { result } = await running;
        const holder = Number(await readFile(mode === 'timeout' ? ready : `${ready}.up`, 'utf8'));
        leftovers.push(holder);

        expect(result.success).toBe(false);
        expect(alive(holder)).toBe(true);
        expect(order.slice(0, 2)).toEqual(['held', mode === 'timeout' ? 'failed' : 'cancelled']);
        expect(holds[0]?.reason).toMatch(/of node start still holds the node's output/);
      } finally {
        trees.release();
      }
    },
    15000
  );

  // The sub-run works on the run's slots, so the run's end would free them under it.
  it('a run asked to stop asks its sub-runs too, and records its end after theirs', async () => {
    const { store, order } = recordingStore();
    const ready = join(cwd, 'ready');
    const running = run(
      store,
      `touch '${ready}'\nwhile [ ! -f '${ready}.go' ]; do sleep 0.05; done`
    );
    while (!existsSync(ready)) await Bun.sleep(20);
    const [parent] = store.runs.values();
    if (!parent) throw new Error('No run');
    // Another process executes the sub-run: one that is alive, and is not this one.
    const child = await store.createWorkflowRun({
      workflow_name: 'elsewhere',
      user_message: '',
      parent_run_id: parent.id,
      metadata: { execution_owner: { host: hostname(), pid: process.ppid } },
    });
    await store.updateWorkflowRun(child.id, { status: 'paused' });

    const request = { at: new Date().toISOString(), by: null };
    await store.requestRunStop(parent.id, request);
    await writeFile(`${ready}.go`, '');
    const childAsked = async () => (await store.getWorkflowRun(child.id))?.metadata.stop_requested;
    while ((await childAsked()) === undefined) await Bun.sleep(20);
    await Bun.sleep(600);
    expect((await store.getWorkflowRun(parent.id))?.status).toBe('running');

    await store.cancelWorkflowRun(child.id);
    await running;
    expect((await store.getWorkflowRun(parent.id))?.status).toBe('cancelled');
    expect(order).toEqual(['cancelled', 'cancelled']);
  }, 15000);

  // The end frees the checkout, so a node that ends the run waits for the ones beside it.
  it('a cancel node records the end only after the node beside it stopped and was held', async () => {
    const { store, order, holds } = recordingStore();
    const trees = recordNodeProcessTrees();
    const pids = join(cwd, 'pids');
    const escape = `const c = Bun.spawn(['/bin/sleep', '300'], {detached: true, stdio: ['ignore', 'inherit', 'inherit']}); require('fs').writeFileSync(${JSON.stringify(pids)}, process.argv[1] + ' ' + c.pid); process.exit(0);`;
    const platform = makePlatform();
    // The cancel node says so before it ends the run: hold it until the other node is running.
    platform.sendMessage = async (_conversation, message) => {
      if (message.includes('Workflow cancelled'))
        while (!existsSync(`${pids}.up`)) await Bun.sleep(20);
    };
    const cancel = store.cancelWorkflowRun;
    let writerAtCancel: boolean | undefined;
    store.cancelWorkflowRun = async (...args) => {
      writerAtCancel = alive(Number((await readFile(`${pids}.up`, 'utf8')).split(' ')[0]));
      return cancel(...args);
    };
    try {
      const { result } = await run(
        store,
        `'${process.execPath}' -e ${quoted(escape)} $$\nmv '${pids}' '${pids}.up'\nsleep 300`,
        '  - id: stop\n    cancel: rejected on purpose\n',
        platform
      );
      const holder = Number((await readFile(`${pids}.up`, 'utf8')).split(' ')[1]);
      leftovers.push(holder);

      expect(alive(holder)).toBe(true);
      expect(writerAtCancel).toBe(false);
      expect(order).toEqual(['held', 'cancelled']);
      expect(holds[0]?.reason).toContain('of node start');
      expect(result).toMatchObject({ success: true, cancelledByNode: { nodeId: 'stop' } });
    } finally {
      trees.release();
    }
  }, 15000);
});
