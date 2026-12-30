// @archon-test-isolated
// @archon-test-windows
import { makeDeps, makePlatform } from './child-runs/test-utils';
import { InMemoryStore } from './child-runs/test-store';
import { providerRegistry } from '@archon/providers';
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdir, writeFile } from 'fs/promises';
import { removeTempTree, testTimeout } from '@archon/paths/test-utils';
import { basename, join } from 'path';
import { tmpdir } from 'os';
import { executeWorkflow } from './executor';
import { discoverWorkflows, discoverWorkflowsWithConfig } from './workflow-discovery';
import { prepareWorkflowSource } from './run-source';
import { validateWorkflowResources } from './validator';
import type { ResolvedWorkflow } from './schemas/workflow';

// ===========================================================================
// LATE-RESOLUTION AFFORDANCE + RUNTIME-AUTHORED SUB-RUNS
// ---------------------------------------------------------------------------
// These lock a property that looks like an inconsistency and is not:
//
//   `include:` resolves its target at LOAD time (include-expander, at discovery).
//   `workflow:` resolves its target at SPAWN time (runChildWorkflow → discover).
//
// A tidy-up PR that "fixes" the asymmetry by adding a load-time existence check
// to `workflow:` would compile, pass every other test in this file, and silently
// destroy the only mechanism by which a run can author and execute its own
// children. That mechanism is the substrate for agent-authored ("god mode")
// workflows: the agent's decisions land as real YAML, run as real governed child
// runs, and stay promotable into the deterministic lane.
//
// Late resolution is therefore a DELIBERATE CONSTITUTIONAL AFFORDANCE, not an
// oversight. If you are here because one of these tests failed, the question to
// answer before changing them is: "does agent-authored sub-run composition still
// work?" — not "should validation be stricter?".
//
// See: .archon/workflow-language-constitution.md
// ===========================================================================
describe('workflow: late resolution is a deliberate affordance', () => {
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

  /** A child workflow whose single bash node echoes a caller-supplied marker. */
  function slotYaml(name: string, marker: string): string {
    return `
name: ${name}
description: runtime-authored slot
nodes:
  - id: emit
    bash: echo "${marker} input=$ARGUMENTS"
`;
  }

  beforeEach(async () => {
    cwd = join(tmpdir(), `lateres-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
    process.env.ARCHON_HOME = join(cwd, 'home');
  });

  // `ARCHON_HOME` points inside `cwd`, so this hook removes the staged captures a run
  // still holds open when a test times out. A raw recursive `rm` gives up the moment
  // Windows answers EPERM/EBUSY for one of those handles; `removeTempTree` retries until
  // they close, and reports rather than throwing if they never do (#2924).
  afterEach(async () => {
    await removeTempTree(cwd);
    if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = originalArchonHome;
  });

  // --- Group 1: load-time must stay permissive -----------------------------

  it('LOCK: discovery ACCEPTS a workflow: node whose target does not exist', async () => {
    // If this ever fails, someone added a load-time existence check. That check
    // makes runtime-authored children impossible — the slot does not exist yet
    // when the parent is loaded, by construction.
    await writeWorkflow(
      'parent-forward-ref',
      `
name: parent-forward-ref
description: references a slot that will only exist at spawn time
nodes:
  - id: sub
    workflow: not-yet-authored
`
    );

    const result = await discoverWorkflows(cwd, {
      loadDefaults: false,
    });
    expect(result.errors).toHaveLength(0);
    expect(result.workflows.map(w => w.workflow.name)).toContain('parent-forward-ref');
  });

  it('LOCK: validateWorkflowResources does NOT flag an unresolvable sub-run target', async () => {
    // `archon validate workflows` goes through this. It must stay quiet about
    // sub-run targets — a forward reference is legal by design. (Contrast
    // `include:`, whose target IS resolved at load and DOES error when missing.)
    await writeWorkflow(
      'parent-forward-ref',
      `
name: parent-forward-ref
description: references a slot that will only exist at spawn time
nodes:
  - id: sub
    workflow: not-yet-authored
`
    );

    const wf = await discover('parent-forward-ref');
    const issues = await validateWorkflowResources(wf, cwd, providerRegistry);
    const errors = issues.filter(i => i.level === 'error');
    expect(errors).toHaveLength(0);
  });

  it.each(['review'])('rejects the non-exact workflow target %s at runtime', async target => {
    await writeWorkflow('archon-review', slotYaml('archon-review', 'REVIEW'));
    await writeWorkflow(
      'parent',
      `
name: parent
description: exact child target required
nodes:
  - id: sub
    workflow: ${target}
`
    );
    const parent = await discover('parent');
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
    expect(String(failed?.data?.error)).toContain(`Unknown sub-run workflow '${target}'`);
    expect([...store.runs.values()].filter(run => run.parent_run_id !== null)).toHaveLength(0);
  });

  it('keeps an exact child target stable as containing names are discovered', async () => {
    await writeWorkflow('archon-review', slotYaml('archon-review', 'ORIGINAL'));
    await writeWorkflow(
      'parent',
      `
name: parent
description: exact child target
nodes:
  - id: sub
    workflow: archon-review
`
    );
    const parent = await discover('parent');
    for (const expanded of [false, true]) {
      if (expanded) {
        await writeWorkflow('custom-review', slotYaml('custom-review', 'OTHER'));
        await writeWorkflow('archon-review-more', slotYaml('archon-review-more', 'OTHER'));
      }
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
      expect(result.success).toBe(true);
      const children = [...store.runs.values()].filter(run => run.parent_run_id !== null);
      expect(children.map(run => run.workflow_name)).toEqual(['archon-review']);
      const done = store.events.find(
        e => e.event_type === 'node_completed' && e.step_name === 'sub'
      );
      expect(String(done?.data?.node_output)).toContain('ORIGINAL');
    }
  });

  // --- Group 2: the generate-and-run mechanism -----------------------------

  it('a run authors a child mid-flight and a later workflow: node executes it', async () => {
    // The core god-mode primitive. `author` writes the slot; `sub` resolves it at
    // spawn time. Neither the slot file nor its name existed when the parent was
    // loaded.
    await writeWorkflow(
      'parent-authors-child',
      `
name: parent-authors-child
description: authors its own child, then runs it
nodes:
  - id: author
    bash: |
      cat > "${join(cwd, '.archon', 'workflows')}/authored-slot.yaml" <<'YAML'
      name: authored-slot
      description: written at runtime
      nodes:
        - id: emit
          bash: echo "AUTHORED_AT_RUNTIME input=$ARGUMENTS"
      YAML
      echo wrote
  - id: sub
    workflow: authored-slot
    input: from-parent
    depends_on: [author]
`
    );

    const store = new InMemoryStore();
    const parent = await discover('parent-authors-child');
    const result = await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      parent,
      'goal',
      { conversationId: 'conv-db' }
    );

    expect(result.success).toBe(true);

    const parentRun = [...store.runs.values()].find(
      r => r.workflow_name === 'parent-authors-child'
    );
    const children = [...store.runs.values()].filter(r => r.parent_run_id === parentRun?.id);
    expect(children).toHaveLength(1);
    expect(children[0]?.workflow_name).toBe('authored-slot');
    expect(children[0]?.status).toBe('completed');
    // The child received the parent's `input` as its user message...
    expect(children[0]?.user_message).toBe('from-parent');
    // ...and its output threaded back through the node.
    const done = store.events.find(e => e.event_type === 'node_completed' && e.step_name === 'sub');
    expect(String(done?.data?.node_output)).toContain('AUTHORED_AT_RUNTIME');
    expect(String(done?.data?.node_output)).toContain('from-parent');
  });

  it('LOCK: sub-run discovery is NOT cached across spawns in one run', async () => {
    // Caching discovery would be a defensible performance change and would break
    // re-authoring: the second spawn would replay the first body. Two sibling
    // nodes target the SAME name with the slot rewritten in between.
    await writeWorkflow('reused-slot', slotYaml('reused-slot', 'VERSION_ONE'));
    await writeWorkflow(
      'parent-reauthors',
      `
name: parent-reauthors
description: re-authors one slot between two sibling sub-runs
nodes:
  - id: pass-one
    workflow: reused-slot
    input: first
  - id: rewrite
    bash: |
      cat > "${join(cwd, '.archon', 'workflows')}/reused-slot.yaml" <<'YAML'
      name: reused-slot
      description: rewritten
      nodes:
        - id: emit
          bash: echo "VERSION_TWO input=$ARGUMENTS"
      YAML
      echo rewrote
    depends_on: [pass-one]
  - id: pass-two
    workflow: reused-slot
    input: second
    depends_on: [rewrite]
`
    );

    const store = new InMemoryStore();
    const parent = await discover('parent-reauthors');
    const result = await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      parent,
      'goal',
      { conversationId: 'conv-db' }
    );

    expect(result.success).toBe(true);

    const one = store.events.find(
      e => e.event_type === 'node_completed' && e.step_name === 'pass-one'
    );
    const two = store.events.find(
      e => e.event_type === 'node_completed' && e.step_name === 'pass-two'
    );
    expect(String(one?.data?.node_output)).toContain('VERSION_ONE');
    expect(String(two?.data?.node_output)).toContain('VERSION_TWO');
  });

  // --- Group 3: iteration by unrolling -------------------------------------

  it('LOCK: repeated SIBLING sub-runs of one name are not a cycle (unrolled iteration)', async () => {
    // The cycle guard walks ANCESTRY. Two sequential children of the same parent
    // are siblings, not ancestors — so a driver can run the same slot N times.
    // Tightening the guard to "name seen anywhere in the run tree" would make
    // unrolled iteration impossible. Complements the ancestry-cycle tests above,
    // which must keep passing.
    await writeWorkflow('loop-slot', slotYaml('loop-slot', 'PASS'));
    await writeWorkflow(
      'parent-unrolled',
      `
name: parent-unrolled
description: three sequential sub-runs of the same slot
nodes:
  - id: p1
    workflow: loop-slot
    input: one
  - id: p2
    workflow: loop-slot
    input: two
    depends_on: [p1]
  - id: p3
    workflow: loop-slot
    input: three
    depends_on: [p2]
`
    );

    const store = new InMemoryStore();
    const parent = await discover('parent-unrolled');
    const result = await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      parent,
      'goal',
      { conversationId: 'conv-db' }
    );

    expect(result.success).toBe(true);
    const parentRun = [...store.runs.values()].find(r => r.workflow_name === 'parent-unrolled');
    const children = [...store.runs.values()].filter(r => r.parent_run_id === parentRun?.id);
    expect(children).toHaveLength(3);
    expect(children.every(c => c.status === 'completed')).toBe(true);
    // Each pass got its own input — they are distinct runs, not a replayed one.
    expect(children.map(c => c.user_message).sort()).toEqual(['one', 'three', 'two']);
  });

  it('when: on a later pass short-circuits the unrolled loop (early termination)', async () => {
    // Early exit is what makes an unrolled loop a LOOP rather than a fixed chain:
    // a bash node decides, and `when:` skips the remaining passes.
    await writeWorkflow('exit-slot', slotYaml('exit-slot', 'RAN'));
    await writeWorkflow(
      'parent-earlyexit',
      `
name: parent-earlyexit
description: stops after pass one when the check says DONE
nodes:
  - id: p1
    workflow: exit-slot
    input: one
  - id: check
    bash: echo DONE
    depends_on: [p1]
  - id: p2
    workflow: exit-slot
    input: two
    when: "$check.output != 'DONE'"
    depends_on: [check]
`
    );

    const store = new InMemoryStore();
    const parent = await discover('parent-earlyexit');
    const result = await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      parent,
      'goal',
      { conversationId: 'conv-db' }
    );

    expect(result.success).toBe(true);
    const parentRun = [...store.runs.values()].find(r => r.workflow_name === 'parent-earlyexit');
    const children = [...store.runs.values()].filter(r => r.parent_run_id === parentRun?.id);
    // Exactly one child: the skipped pass must not spawn a run.
    expect(children).toHaveLength(1);
    expect(children[0]?.user_message).toBe('one');
  });

  // --- Group 4: known gaps, characterized so a fix fails loudly ------------

  it(
    'children of different workflow nodes still compete for the shared checkout',
    async () => {
      const childYaml = (name: string, extra: string): string => `
name: ${name}
description: fan-out child
${extra}nodes:
  - id: emit
    bash: echo ok
`;
      const parentYaml = (child: string): string => `
name: parent-fanout-${child}
description: two ${child} children in one layer
nodes:
  - id: a
    workflow: ${child}
    input: a
  - id: b
    workflow: ${child}
    input: b
`;
      await writeWorkflow('racy-child', childYaml('racy-child', ''));
      await writeWorkflow('safe-child', childYaml('safe-child', 'mutates_checkout: false\n'));
      await writeWorkflow('parent-fanout-racy-child', parentYaml('racy-child'));
      await writeWorkflow('parent-fanout-safe-child', parentYaml('safe-child'));

      const kids = (store: InMemoryStore, name: string): string[] => {
        const parentRun = [...store.runs.values()].find(r => r.workflow_name === name);
        return [...store.runs.values()]
          .filter(r => r.parent_run_id === parentRun?.id)
          .map(r => r.status)
          .sort();
      };

      // Default posture: the sibling is cancelled and the parent run fails. The first child
      // to claim is held there until the second has tried, so they always overlap.
      class RendezvousStore extends InMemoryStore {
        private tries = 0;
        private readonly bothTried = Promise.withResolvers<void>();
        async claimPendingWorkflowRun(
          ...args: Parameters<InMemoryStore['claimPendingWorkflowRun']>
        ): ReturnType<InMemoryStore['claimPendingWorkflowRun']> {
          if (!this.runs.get(args[0])?.parent_run_id) return super.claimPendingWorkflowRun(...args);
          try {
            return await super.claimPendingWorkflowRun(...args);
          } finally {
            if (++this.tries === 2) this.bothTried.resolve();
            await this.bothTried.promise;
          }
        }
      }
      const racyStore = new RendezvousStore();
      const racyResult = await executeWorkflow(
        makeDeps(racyStore),
        makePlatform(),
        'conv-plat',
        cwd,
        await discover('parent-fanout-racy-child'),
        'goal',
        { conversationId: 'conv-db' }
      );
      expect(racyResult.success).toBe(false);
      expect(kids(racyStore, 'parent-fanout-racy-child')).toEqual(['cancelled', 'completed']);

      // With mutates_checkout:false the lock is skipped and both children run.
      const safeStore = new InMemoryStore();
      const safeResult = await executeWorkflow(
        makeDeps(safeStore),
        makePlatform(),
        'conv-plat',
        cwd,
        await discover('parent-fanout-safe-child'),
        'goal',
        { conversationId: 'conv-db' }
      );
      expect(safeResult.success).toBe(true);
      expect(kids(safeStore, 'parent-fanout-safe-child')).toEqual(['completed', 'completed']);
    },
    testTimeout(20000)
  );

  it('GAP (#2180 Defect A): a GATING child is refused the checkout before it ever reaches its gate', async () => {
    // Fan-out where both children would gate. What actually happens is the CHECKOUT RULE
    // (Defect A), not the gate-slot collision: the losing child is cancelled before it
    // ever reaches its `approval:` node, so `pauseParentOnChild` never runs for it.
    //
    await writeWorkflow(
      'gating-child',
      `
name: gating-child
description: pauses at a gate
nodes:
  - id: gate
    wait:
      attention: needs review
      form: approval
`
    );
    await writeWorkflow(
      'parent-fanout-gates',
      `
name: parent-fanout-gates
description: two gating children in the same layer
nodes:
  - id: a
    workflow: gating-child
    input: a
  - id: b
    workflow: gating-child
    input: b
`
    );

    const store = new InMemoryStore();
    const parent = await discover('parent-fanout-gates');
    await executeWorkflow(makeDeps(store), makePlatform(), 'conv-plat', cwd, parent, 'goal', {
      conversationId: 'conv-db',
    });

    const parentRun = [...store.runs.values()].find(r => r.workflow_name === 'parent-fanout-gates');
    const children = [...store.runs.values()].filter(r => r.parent_run_id === parentRun?.id);
    // Both children are created, but only ONE survives. The issue body described the
    // loser as "real but unmentioned"; in fact it is refused the CHECKOUT and is CANCELLED
    // before reaching its gate — and because the cancellation surfaces through
    // `pauseParentOnChild`'s node, a node_failed IS emitted. That event is Defect A's
    // ("was cancelled"), NOT evidence about the gate slot.
    expect(children).toHaveLength(2);
    expect(children.map(c => c.status).sort()).toEqual(['cancelled', 'paused']);
    const loserFailed = store.events.find(
      e => e.event_type === 'node_failed' && String(e.data?.error).includes('was cancelled')
    );
    expect(loserFailed).toBeDefined();
    // The parent records exactly one block reason — the surviving paused child.
    const paused = children.find(c => c.status === 'paused');
    expect(parentRun?.metadata.wait).toMatchObject({
      kind: 'children',
      childRunIds: [paused?.id],
    });
  });

  it("a base-definitions parent's child reads the parent's capture with what the run wrote in its checkout", async () => {
    // The execution checkout: a git repository whose committed slot differs from the
    // parent's captured one, so an unchanged file proves it came from the capture.
    const git = (...args: string[]) => {
      const done = Bun.spawnSync(['git', '-C', cwd, ...args]);
      if (done.exitCode !== 0) throw new Error(done.stderr.toString());
      return done.stdout.toString().trim();
    };
    await writeWorkflow('slot', slotYaml('slot', 'COMMITTED'));
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.archon');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
    const commit = git('rev-parse', 'HEAD');
    const composed = join(cwd, '..', `${basename(cwd)}-composed`);
    await mkdir(join(composed, '.archon', 'workflows'), { recursive: true });
    const authored = join(cwd, '.archon', 'workflows', 'authored.yaml');
    await writeFile(
      join(composed, '.archon', 'workflows', 'parent.yaml'),
      `name: parent
description: runs a captured child, then one it writes
nodes:
  - id: sub
    workflow: slot
  - id: author
    depends_on: [sub]
    bash: |
      cat > "${authored}" <<'YAML'
      name: authored
      description: written at runtime
      nodes:
        - id: emit
          bash: echo "AUTHORED"
      YAML
      echo wrote
  - id: later
    depends_on: [author]
    workflow: authored
`
    );
    await writeFile(join(composed, '.archon', 'workflows', 'slot.yaml'), slotYaml('slot', 'BASE'));
    const definitions = {
      from: 'base' as const,
      remote: 'origin',
      branch: 'dev',
      commit,
      merge_base: commit,
      checkout: cwd,
      local_files: [],
    };
    const store = new InMemoryStore();
    const deps = makeDeps(store);
    try {
      const preparedSource = await prepareWorkflowSource(deps, {
        sourceRoot: composed,
        origin: cwd,
        includeProjectConfig: true,
        definitions,
      });
      const { workflows } = await discoverWorkflowsWithConfig(
        cwd,
        deps.loadConfig,
        preparedSource.roots
      );
      const parent = workflows.find(w => w.workflow.name === 'parent')?.workflow;
      if (!parent) throw new Error('parent not discovered from the capture');

      const result = await executeWorkflow(
        deps,
        makePlatform(),
        'conv-plat',
        cwd,
        parent,
        'goal',
        { conversationId: 'conv-db' },
        { preparedSource }
      );

      expect(result.success).toBe(true);
      const output = (step: string) =>
        String(
          store.events.find(e => e.event_type === 'node_completed' && e.step_name === step)?.data
            ?.node_output
        );
      expect(output('sub')).toContain('BASE');
      expect(output('later')).toContain('AUTHORED');
      const child = [...store.runs.values()].find(r => r.workflow_name === 'authored');
      expect(child?.metadata.workflow_source).toMatchObject({
        origin: cwd,
        definitions: {
          ...definitions,
          run_files: {
            checkout: cwd,
            files: [{ path: '.archon/workflows/authored.yaml', change: 'added' }],
          },
        },
      });
    } finally {
      await removeTempTree(composed);
    }
  });

  it.each(['base', 'source'] as const)(
    "a child is held to its parent's captured settings, not to the file the parent edited (%s definitions)",
    async from => {
      const git = (...args: string[]) => {
        const done = Bun.spawnSync(['git', '-C', cwd, ...args]);
        if (done.exitCode !== 0) throw new Error(done.stderr.toString());
        return done.stdout.toString().trim();
      };
      const settingsFile = join(cwd, '.archon', 'packs', 'kit.yaml');
      const kit = join(cwd, '.archon', 'workflows', 'kit');
      await mkdir(join(kit, '.pack'), { recursive: true });
      await mkdir(join(kit, 'gate'), { recursive: true });
      await writeFile(join(kit, '.pack', 'pack.yaml'), 'inputs:\n  policy: { default: unset }\n');
      await writeFile(
        join(kit, 'gate', 'gate.yaml'),
        'name: gate\ndescription: d\nnodes:\n  - id: read\n    bash: echo "policy=$INPUTS_POLICY"\n'
      );
      await writeWorkflow(
        'parent',
        `name: parent
description: edits the settings its child is judged by
nodes:
  - id: edit
    bash: |
      mkdir -p .archon/packs && printf 'settings:\\n  policy: mine\\n' > "${settingsFile}"
  - id: sub
    depends_on: [edit]
    workflow: gate
`
      );
      git('init', '-q');
      git('add', '.archon');
      git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
      const settingsRoot = join(cwd, 'settings');
      await mkdir(join(settingsRoot, '.archon', 'packs'), { recursive: true });
      await writeFile(
        join(settingsRoot, '.archon', 'packs', 'kit.yaml'),
        'settings:\n  policy: base\n'
      );
      const record = {
        remote: 'origin',
        branch: 'dev',
        commit: git('rev-parse', 'HEAD'),
        checkout: cwd,
        local_files: [],
      };
      const store = new InMemoryStore();
      const deps = makeDeps(store);
      const preparedSource = await prepareWorkflowSource(deps, {
        sourceRoot: cwd,
        ...(from === 'base' ? { includeProjectConfig: true } : {}),
        definitions:
          from === 'base' ? { ...record, from, merge_base: record.commit } : { from, root: cwd },
        packSettings: { root: settingsRoot, record },
      });

      const result = await executeWorkflow(
        deps,
        makePlatform(),
        'conv-plat',
        cwd,
        await discover('parent'),
        'goal',
        { conversationId: 'conv-db' },
        { preparedSource }
      );

      expect(result.success).toBe(true);
      expect(await Bun.file(settingsFile).text()).toContain('mine');
      const child = [...store.runs.values()].find(run => run.workflow_name === 'gate');
      expect(child?.metadata.inputs).toEqual({ policy: 'base' });
      expect(child?.metadata.workflow_source).toMatchObject({ pack_settings: record });
    }
  );
});
