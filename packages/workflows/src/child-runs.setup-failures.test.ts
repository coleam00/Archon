// @archon-test-isolated
import { makeDeps, makePlatform } from './child-runs/test-utils';
import { InMemoryStore } from './child-runs/test-store';
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as checkout from './checkout-observation';
import * as fs from 'fs';
import { mkdir, writeFile, readdir } from 'fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import { join, sep } from 'path';
import { tmpdir } from 'os';
import { executeWorkflow } from './executor';
import { hydrateResumableRun } from './run-resume';
import { ResumeCheckoutHeldError } from './store';
import { discoverWorkflows } from './workflow-discovery';
import type { ResolvedWorkflow } from './schemas/workflow';

/** A child's setup fails after its source was staged or while it records its status. */
/**
 * Regression for the recursive `workflow:` sub-run path inside runChildWorkflow
 * (review R1). The wrap the new `capturedSourceOwner` field introduced in
 * #2690 only fires when the field is wired on the child opts. The top-level
 * entry points do; the recursive call from runChildWorkflow did not, so a
 * rename failure inside the child re-leaked the staged capture that the
 * field's docblock says the wrap's `finally` reclaims.
 *
 * The forced rename is what makes this a real regression test: without the
 * wrap, the staged directory under ARCHON_HOME/staged-source/ survives the
 * parent run and would only be reaped by the 6-hour age sweep. With the wrap,
 * it is gone as soon as the recursive executeWorkflow returns.
 */
describe('sub-run staged capture is reclaimed when the recursive rename fails (#2690 R1)', () => {
  let cwd: string;
  const originalArchonHome = process.env.ARCHON_HOME;

  async function writeWorkflow(name: string, yaml: string): Promise<void> {
    await writeFile(join(cwd, '.archon', 'workflows', `${name}.yaml`), yaml);
  }

  async function discover(name: string): Promise<ResolvedWorkflow> {
    const result = await discoverWorkflows(cwd, {
      loadDefaults: false,
    });
    const wf = result.workflows.find(w => w.workflow.name === name);
    if (!wf) throw new Error(`workflow ${name} not found: ${JSON.stringify(result.errors)}`);
    return wf.workflow;
  }

  beforeEach(async () => {
    cwd = join(tmpdir(), `subrun-rename-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
    process.env.ARCHON_HOME = join(cwd, 'home');
  });

  afterEach(async () => {
    await removeTempTree(cwd);
    if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = originalArchonHome;
  });

  it('reclaims the child staged capture when the recursive rename fails', async () => {
    await writeWorkflow(
      'child-rename-fail',
      `
name: child-rename-fail
description: child whose staged capture rename will be forced to fail
nodes:
  - id: work
    prompt: do work for $ARGUMENTS
`
    );
    await writeWorkflow(
      'parent-rename-fail',
      `
name: parent-rename-fail
description: parent whose sub-run rename will be forced to fail
nodes:
  - id: sub
    workflow: child-rename-fail
    input: the-goal
`
    );

    // Publication moves the staged capture into the store with `renameSync`; only that move fails.
    const rename = fs.renameSync;
    const failedMove = spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (String(source).includes(`staged-source${sep}`)) throw new Error('forced rename failure');
      rename(source, target);
    });
    const store = new InMemoryStore();
    try {
      const parent = await discover('parent-rename-fail');
      // The recursive executeWorkflow takes the rename-failure branch and returns
      // {success: false}; runChildWorkflow reads the child back as failed and the
      // `sub` node surfaces that. The parent's run is failed for the same reason.
      const result = await executeWorkflow(
        makeDeps(store),
        makePlatform(),
        'conv-plat',
        cwd,
        parent,
        'goal',
        { conversationId: 'conv-db' }
      );
      expect(result.success).toBe(false);

      const child = [...store.runs.values()].find(r => r.workflow_name === 'child-rename-fail');
      expect(child).toBeDefined();
      expect(child?.status).toBe('failed');

      // The assertion that proves the fix. Without the wrap around the recursive
      // call, the child's UUID-named directory under ARCHON_HOME/staged-source/
      // survives the parent run and only the hourly age sweep reclaims it. With
      // the wrap, the wrap's `finally` reclaims the staged tree the moment
      // executeWorkflow returns.
      const stagedDir = join(cwd, 'home', 'staged-source');
      const stagedEntries = await readdir(stagedDir).catch(() => [] as string[]);
      expect(stagedEntries).toEqual([]);
    } finally {
      failedMove.mockRestore();
    }
  });
});

// #2910: a child's own setup guards record its terminal status too. When one of
// those writes fails, the child has no trustworthy outcome — and the parent must
// not be handed an ordinary "the sub-run errored" node result over a child row
// still sitting at pending/running.
describe("a child's terminal status write fails during setup (#2910)", () => {
  let cwd: string;
  const originalArchonHome = process.env.ARCHON_HOME;

  async function writeWorkflow(name: string, yaml: string): Promise<void> {
    await writeFile(join(cwd, '.archon', 'workflows', `${name}.yaml`), yaml);
  }

  async function discover(name: string): Promise<ResolvedWorkflow> {
    const result = await discoverWorkflows(cwd, {
      loadDefaults: false,
    });
    const wf = result.workflows.find(w => w.workflow.name === name);
    if (!wf) throw new Error(`workflow ${name} not found: ${JSON.stringify(result.errors)}`);
    return wf.workflow;
  }

  beforeEach(async () => {
    cwd = join(tmpdir(), `subrun-setup-write-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
    process.env.ARCHON_HOME = join(cwd, 'home');
  });

  afterEach(async () => {
    await removeTempTree(cwd);
    if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = originalArchonHome;
  });

  async function writeSubRunPair(): Promise<ResolvedWorkflow> {
    await writeWorkflow(
      'child-setup-write',
      `
name: child-setup-write
description: child whose invocation-metadata write is forced to fail
nodes:
- id: work
  prompt: "work"
`
    );
    await writeWorkflow(
      'parent-setup-write',
      `
name: parent-setup-write
description: parent composing child-setup-write
nodes:
- id: sub
  workflow: child-setup-write
  input: the-goal
- id: after
  prompt: "downstream reads $sub.output"
  depends_on: [sub]
`
    );
    return discover('parent-setup-write');
  }

  /** Fail the child's invocation-metadata persist — the write its recovery covers. */
  function breakChildMetadataWrite(store: InMemoryStore): void {
    const realUpdate = store.updateWorkflowRun.bind(store);
    store.updateWorkflowRun = (id, updates) => {
      const row = store.runs.get(id);
      if (row?.parent_run_id && updates.metadata) {
        return Promise.reject(new Error('child metadata write failed'));
      }
      return realUpdate(id, updates);
    };
  }

  it('fails the parent run rather than reporting an ordinary failed child', async () => {
    const parent = await writeSubRunPair();
    const store = new InMemoryStore();
    breakChildMetadataWrite(store);
    const realFail = store.failWorkflowRun.bind(store);
    store.failWorkflowRun = (id, error) => {
      const row = store.runs.get(id);
      if (row?.parent_run_id) return Promise.reject(new Error('child recovery write failed'));
      return realFail(id, error);
    };

    await expect(
      executeWorkflow(makeDeps(store), makePlatform(), 'conv-plat', cwd, parent, 'goal', {
        conversationId: 'conv-db',
      })
    ).rejects.toThrow('Failed to persist terminal workflow status');

    // The parent must not have carried on past the sub-run node.
    const afterCompleted = store.events.some(
      e => e.event_type === 'node_completed' && e.step_name?.includes('after')
    );
    expect(afterCompleted).toBe(false);
  });

  it('reports an ordinary failed child when the recovery write succeeds', async () => {
    // The other side of the branch: the child's status IS recorded, so the parent
    // gets a normal failed-sub-run outcome instead of a rejection.
    const parent = await writeSubRunPair();
    const store = new InMemoryStore();
    breakChildMetadataWrite(store);

    const result = await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      parent,
      'goal',
      { conversationId: 'conv-db' }
    );

    expect(result.success).toBe(false);
    const child = [...store.runs.values()].find(r => r.workflow_name === 'child-setup-write');
    expect(child?.status).toBe('failed');
  });
});

describe('a sub-run whose pack declares forge needs this checkout cannot meet', () => {
  let cwd: string;
  const originalArchonHome = process.env.ARCHON_HOME;

  beforeEach(async () => {
    cwd = join(tmpdir(), `subrun-forge-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const pack = join(cwd, '.archon', 'workflows', 'factory');
    await mkdir(join(pack, '.pack'), { recursive: true });
    await mkdir(join(pack, 'deliver'), { recursive: true });
    await writeFile(join(pack, '.pack', 'pack.yaml'), 'forge:\n  operations: [pr.view]\n');
    await writeFile(
      join(pack, 'deliver', 'deliver.yaml'),
      'name: deliver\ndescription: d\nnodes:\n  - id: work\n    bash: echo SHOULD_NOT_RUN\n'
    );
    await writeFile(
      join(cwd, '.archon', 'workflows', 'parent.yaml'),
      'name: parent\ndescription: d\nnodes:\n  - id: sub\n    workflow: deliver\n'
    );
    process.env.ARCHON_HOME = join(cwd, 'home');
  });

  afterEach(async () => {
    await removeTempTree(cwd);
    if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = originalArchonHome;
  });

  it('is refused before its run row exists, naming the typed reason', async () => {
    const { workflows } = await discoverWorkflows(cwd, {
      loadDefaults: false,
    });
    const parent = workflows.find(w => w.workflow.name === 'parent')?.workflow;
    if (!parent) throw new Error('parent not discovered');
    const store = new InMemoryStore();
    const result = await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv',
      cwd,
      parent,
      'goal',
      { conversationId: 'conv-db' }
    );
    expect(result.success).toBe(false);
    const failed = store.events.find(e => e.event_type === 'node_failed' && e.step_name === 'sub');
    expect(String(failed?.data?.error)).toContain("pack 'factory' needs a forge");
    expect(String(failed?.data?.error)).toContain('(no_forge_remote)');
    expect([...store.runs.values()].filter(run => run.parent_run_id !== null)).toHaveLength(0);
  });
});

describe('a failed child whose checkout another run took', () => {
  const originalArchonHome = process.env.ARCHON_HOME;
  let cwd: string;

  beforeEach(async () => {
    cwd = join(tmpdir(), `subrun-held-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
    process.env.ARCHON_HOME = join(cwd, 'home');
  });

  afterEach(async () => {
    await removeTempTree(cwd);
    if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = originalArchonHome;
  });

  it('fails the resumed parent naming that run, and is driven again by the next resume', async () => {
    const write = (name: string, node: string) =>
      writeFile(
        join(cwd, '.archon', 'workflows', `${name}.yaml`),
        `name: ${name}\ndescription: ${name}\nnodes:\n  - id: work\n    ${node}\n`
      );
    await write('flaky', `bash: 'test -f marker || { touch marker; exit 3; }'`);
    await write('parent', 'workflow: flaky');
    const { workflows } = await discoverWorkflows(cwd, {
      loadDefaults: false,
    });
    const parent = workflows.find(({ workflow }) => workflow.name === 'parent')!.workflow;
    const store = new InMemoryStore();
    const deps = makeDeps(store);
    const drive = (opts?: Awaited<ReturnType<typeof hydrateResumableRun>>) =>
      executeWorkflow(
        ...([deps, makePlatform(), 'conv-plat', cwd, parent, 'goal'] as const),
        { conversationId: 'conv-db' },
        opts
      );
    const parentId = (await drive()).workflowRunId!;
    const child = [...store.runs.values()].find(run => run.parent_run_id === parentId)!;
    expect(child.status).toBe('failed');
    const resumeParent = async () =>
      drive(await hydrateResumableRun(deps, (await store.getWorkflowRun(parentId))!));

    const resume = store.resumeWorkflowRun;
    store.resumeWorkflowRun = id =>
      id === child.id
        ? Promise.reject(new ResumeCheckoutHeldError(id, 'failed', 'other-run'))
        : resume(id);
    expect((await resumeParent()).success).toBe(false);
    expect(JSON.stringify(store.events)).toContain('is held by run other-run');
    expect((await store.getWorkflowRun(child.id))?.status).toBe('failed');

    store.resumeWorkflowRun = resume;
    expect((await resumeParent()).success).toBe(true);
    expect((await store.getWorkflowRun(child.id))?.status).toBe('completed');
  });
});

describe('a child whose setup failed before it started', () => {
  const originalArchonHome = process.env.ARCHON_HOME;
  let cwd: string;

  beforeEach(async () => {
    cwd = join(tmpdir(), `subrun-setup-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
    process.env.ARCHON_HOME = join(cwd, 'home');
  });

  afterEach(async () => {
    await removeTempTree(cwd);
    if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = originalArchonHome;
  });

  // A setup failure is the child breaking, not a deliberate stop: both passes report
  // it as a failed child, naming it once with its own reason.
  it('fails the parent as a failed child once, on the first pass and on resume', async () => {
    const write = (name: string, node: string) =>
      writeFile(
        join(cwd, '.archon', 'workflows', `${name}.yaml`),
        `name: ${name}\ndescription: ${name}\nnodes:\n  - id: work\n    ${node}\n`
      );
    await write('kid', `bash: 'echo hi'`);
    await write('parent', 'workflow: kid');
    const { workflows } = await discoverWorkflows(cwd, { loadDefaults: false });
    const parent = workflows.find(({ workflow }) => workflow.name === 'parent')!.workflow;
    const store = new InMemoryStore();
    const deps = makeDeps(store);
    // The child's setup reads config while its row is live: pending on the first pass,
    // before the executor's own failure handling can settle it, so the parent's cleanup
    // fails it; running when the resumed parent re-drives it. Parent reads pass.
    const loadConfig = deps.loadConfig;
    deps.loadConfig = (...args) =>
      [...store.runs.values()].some(
        run => run.parent_run_id && (run.status === 'pending' || run.status === 'running')
      )
        ? Promise.reject(new Error('config unreadable'))
        : loadConfig(...args);
    const drive = (opts?: Awaited<ReturnType<typeof hydrateResumableRun>>) =>
      executeWorkflow(
        ...([deps, makePlatform(), 'conv-plat', cwd, parent, 'goal'] as const),
        { conversationId: 'conv-db' },
        opts
      );
    const nodeFailures = () =>
      store.events
        .filter(e => e.event_type === 'node_failed')
        .map(e => [e.data?.error, e.data?.failure_kind]);

    const parentId = (await drive()).workflowRunId!;
    const child = [...store.runs.values()].find(run => run.parent_run_id === parentId)!;
    expect(child.status).toBe('failed');
    expect(child.metadata?.error).toBe('config unreadable');
    const expected = ["Sub-run 'kid' errored: config unreadable", 'child_failed'];
    expect(nodeFailures()).toEqual([expected]);

    await drive(await hydrateResumableRun(deps, (await store.getWorkflowRun(parentId))!));
    expect(nodeFailures()).toEqual([expected, expected]);
    expect((await store.getWorkflowRun(child.id))?.status).toBe('failed');
  });

  // Once the child's executor claimed it, the child is that executor's to fail: it must not
  // stay running with nothing driving it.
  it('fails a child whose setup throws after its claim with its own error', async () => {
    const write = (name: string, node: string) =>
      writeFile(
        join(cwd, '.archon', 'workflows', `${name}.yaml`),
        `name: ${name}\ndescription: ${name}\nnodes:\n  - id: work\n    ${node}\n`
      );
    await write('kid', `bash: 'echo hi'`);
    await write('parent', 'workflow: kid');
    const { workflows } = await discoverWorkflows(cwd, { loadDefaults: false });
    const parent = workflows.find(({ workflow }) => workflow.name === 'parent')!.workflow;
    const store = new InMemoryStore();
    const deps = makeDeps(store);
    // The checkout sample is taken right after the claim; it throws only for the child.
    const sample = checkout.sampleCheckout;
    const spy = spyOn(checkout, 'sampleCheckout').mockImplementation((...args) =>
      [...store.runs.values()].some(run => run.parent_run_id && run.status === 'running')
        ? Promise.reject(new Error('checkout unreadable'))
        : sample(...args)
    );
    try {
      const parentId = (
        await executeWorkflow(deps, makePlatform(), 'conv-plat', cwd, parent, 'goal', {
          conversationId: 'conv-db',
        })
      ).workflowRunId!;
      const child = [...store.runs.values()].find(run => run.parent_run_id === parentId)!;
      expect(child.status).toBe('failed');
      expect(child.metadata?.error).toBe('checkout unreadable');
      expect(
        store.events.filter(e => e.event_type === 'node_failed').map(e => e.data?.error)
      ).toEqual(["Sub-run 'kid' errored: checkout unreadable"]);
    } finally {
      spy.mockRestore();
    }
  });
});
