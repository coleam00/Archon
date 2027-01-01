// @archon-test-isolated
import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { serializeDeferredNodeUsage } from './test-utils';
import { captureStubLogOutput, removeTempTree } from '@archon/paths/test-utils';
import * as paths from '@archon/paths';
import {
  readItemUsage,
  readRunUsageReport,
  readRunUsageReports,
  type RunUsageReadStore,
} from './run-usage-read';
import { finishNodeExecution, newNodeInvocation, startNodeExecution } from './node-execution';
import { serializeNodeStateRecord } from './node-record-serialization';
import type { WorkflowRun } from './schemas/workflow-run';
import { makeRun, opsCwd } from './engine-contract-fixtures';
import { foldDagResumeSnapshot } from './dag-resume-snapshot';
import type { DagUsageEventRow } from './store';
import { serializeRunUsage } from './schemas/run-usage';

// `makeRun` gives each run a real checkout; this file removes it.
afterAll(() => removeTempTree(opsCwd()));
import type { WorkflowEventRow } from './schemas/workflow-event';
import { USAGE_METRICS } from './schemas/run-usage-report';

/**
 * Everything the reader logs, as the production serializer writes it, so a raw error's message
 * or stack would show up here. The reader caches its logger on first use, so this file runs in
 * its own process (`@archon-test-isolated`): a shared process would either hand the reader the
 * real logger first or leak this `createLogger` spy into other tests.
 */
const logged = (() => {
  const logger = paths.createLogger('test');
  spyOn(paths, 'createLogger').mockReturnValue(logger);
  return captureStubLogOutput(logger).output;
})();

function run(
  id: string,
  metadata: Record<string, unknown> = {
    total_cost_usd: 0.25,
    total_tokens_in: 4,
    total_tokens_out: 2,
  }
): WorkflowRun {
  return makeRun({
    id,
    status: 'completed',
    user_message: 'PRIVATE_MESSAGE',
    metadata,
    completed_at: new Date(),
  });
}

function agentEvent(
  runId: string,
  usage: { costUsd: number; tokens: { input: number; output: number } } = {
    costUsd: 0.25,
    tokens: { input: 4, output: 2 },
  }
): WorkflowEventRow {
  const started = startNodeExecution({
    runId,
    path: 'build',
    node: { id: 'build', kind: 'agent', source: { kind: 'inline', prompt: 'PRIVATE_PROMPT' } },
    invocation: newNodeInvocation(),
    provider: 'claude',
    sessionId: 'PRIVATE_SESSION',
  });
  const record = serializeNodeStateRecord(
    finishNodeExecution(
      started,
      { status: 'completed' },
      { ...usage, output: { text: 'PRIVATE_OUTPUT' } }
    )
  );
  return {
    id: `${runId}-event`,
    step_index: null,
    created_at: new Date().toISOString(),
    ...record,
  };
}

function parentEvent(childIds: string[], costUsd = 0.25, runId = 'parent'): WorkflowEventRow {
  return {
    id: `${runId}-event-${childIds.join('-')}`,
    workflow_run_id: runId,
    event_type: 'node_completed',
    step_name: 'children',
    step_index: null,
    created_at: new Date().toISOString(),
    data: {
      type: 'workflow',
      cost_usd: costUsd,
      tokens: { input: 4, output: 2 },
      child_usage: childIds.map(childRunId => ({
        childRunId,
        costUsd: 0.25,
        tokens: { input: 4, output: 2 },
      })),
    },
  };
}

/** A store whose history rows keep `data` as stored, text that does not parse included. */
function source(runs: WorkflowRun[], events: (DagUsageEventRow & { workflow_run_id: string })[]) {
  const store: RunUsageReadStore = {
    listUsageHistories: async (ids, eventTypes) => {
      return new Map(
        ids.map(id => [
          id,
          events.filter(
            event =>
              event.workflow_run_id === id && eventTypes.some(type => type === event.event_type)
          ),
        ])
      );
    },
    getWorkflowRunsByIds: async ids => {
      return runs.filter(row => ids.includes(row.id));
    },
    findChildRuns: async id => runs.filter(row => row.parent_run_id === id),
  };
  return { store };
}

describe('usage history reads', () => {
  it('reads one root without carrying message, prompt, session or output text', async () => {
    const root = run('one');
    const fixture = source([root], [agentEvent(root.id)]);
    const report = await readRunUsageReport(fixture.store, root);
    expect(report.coverage.usd.state).toBe('complete');
    for (const marker of ['PRIVATE_MESSAGE', 'PRIVATE_PROMPT', 'PRIVATE_SESSION', 'PRIVATE_OUTPUT'])
      expect(JSON.stringify(report)).not.toContain(marker);
  });

  it('preserves totals and records the run unavailable when its history read fails', async () => {
    const root = run('one');
    const fixture = source([root], []);
    fixture.store.listUsageHistories = async () => {
      throw new Error('unavailable');
    };
    const report = await readRunUsageReport(fixture.store, root);
    expect(report.totals.usd).toBe(0.25);
    expect(report.coverage.usd).toMatchObject({
      state: 'unknown',
      recordedNodes: 0,
      expectedNodes: null,
    });
    expect(report.coverage.usd.gaps).toContainEqual({ reason: 'history_unavailable' });
  });

  it('keeps a readable run when another run history fails its read', async () => {
    const fixture = source([run('bad'), run('good')], [agentEvent('good')]);
    fixture.store.listUsageHistories = async ids => {
      if (ids.includes('bad')) throw new Error('database down');
      return new Map(ids.map(id => [id, id === 'good' ? [agentEvent('good')] : []]));
    };
    const good = await readRunUsageReport(fixture.store, run('good'));
    const bad = await readRunUsageReport(fixture.store, run('bad'));
    expect(good.coverage.usd.state).toBe('complete');
    expect(bad.coverage.usd.gaps).toContainEqual({
      reason: 'history_unavailable',
    });
  });

  it('degrades only the run carrying malformed typed metadata, and logs why', async () => {
    const malformed = agentEvent('bad');
    malformed.data = { ...malformed.data, invocation: { invalid: true } };
    const fixture = source([run('bad'), run('good')], [malformed, agentEvent('good')]);
    const before = logged().length;
    const bad = await readRunUsageReport(fixture.store, run('bad'));
    const good = await readRunUsageReport(fixture.store, run('good'));
    expect(bad.coverage.usd.gaps).toContainEqual({
      path: 'build',
      reason: 'record_unreadable',
    });
    expect(good.coverage.usd.state).toBe('complete');
    expect(logged().slice(before)).toContain('"level":40'); // a warning was logged
  });

  it('keeps the text a store read error quotes out of its warnings', async () => {
    const root = run('one');
    const fixture = source([root], []);
    fixture.store.listUsageHistories = async () => {
      throw new Error('duplicate key value: Key (data)=(PRIVATE_ROW) already exists');
    };
    const before = logged().length;
    const report = await readRunUsageReport(fixture.store, root);
    expect(report.coverage.usd.gaps).toContainEqual({
      reason: 'history_unavailable',
    });
    const lines = logged().slice(before);
    expect(lines).toContain('"level":40'); // a warning was logged
    expect(lines).not.toContain('PRIVATE_ROW');
  });

  it('keeps the text a child row error quotes out of its warnings', async () => {
    const fixture = source([], [parentEvent(['child'])]);
    fixture.store.getWorkflowRunsByIds = async () => {
      throw new Error(
        'Failed to get workflow runs by id: JSON Parse error: Unexpected identifier "PRIVATE_ROW"'
      );
    };
    const before = logged().length;
    await readRunUsageReport(fixture.store, run('parent'));
    const lines = logged().slice(before);
    expect(lines).toContain('"level":40'); // a warning was logged
    expect(lines).not.toContain('PRIVATE_ROW');
  });

  it.each([null, ''])('names a node usage row whose path is %s', async stepName => {
    const missing = agentEvent('bad');
    missing.step_name = stepName;
    const fixture = source([run('bad'), run('good')], [missing, agentEvent('good')]);
    const bad = await readRunUsageReport(fixture.store, run('bad'));
    const good = await readRunUsageReport(fixture.store, run('good'));
    expect(bad.coverage.usd.gaps).toContainEqual({
      reason: 'record_unreadable',
    });
    expect(bad.coverage.usd.state).not.toBe('complete');
    expect(good.coverage.usd.state).toBe('complete');
  });

  // Compose fan-out resume reads its prior usage through the same snapshot fold, and terminal
  // telemetry sends the snapshot's total (it carries no partial flag), so the snapshot stands
  // for them here. The store fake keeps data as stored, as listUsageHistories does.
  it.each(['node_completed', 'node_deferred_usage'])(
    'gives resume and the report the same partial total past a %s row that is not JSON',
    async eventType => {
      const build = agentEvent('one');
      const unreadable = {
        workflow_run_id: 'one',
        step_name: 'review',
        event_type: eventType,
        data: '{',
      };
      const snapshot = await foldDagResumeSnapshot([build, unreadable], 'one');
      expect(snapshot).toMatchObject({ costUsd: 0.25, costPartial: true });
      const root = run('one', serializeRunUsage(snapshot));
      const report = await readRunUsageReport(source([root], [build, unreadable]).store, root);
      expect(report.totals.usd).toBe(0.25);
      expect(report.coverage.usd.state).toBe('partial');
      expect(report.coverage.usd.gaps).toContainEqual({
        path: 'review',
        reason: 'record_unreadable',
      });
    }
  );

  it('names deferred usage without a path', async () => {
    const started = startNodeExecution({
      runId: 'bad',
      path: 'build',
      node: { id: 'build', kind: 'agent', source: { kind: 'inline', prompt: 'p' } },
      invocation: newNodeInvocation(),
      provider: 'claude',
    });
    const deferred = serializeDeferredNodeUsage(
      finishNodeExecution(started, { status: 'suspended', point: 'interactive_loop' }, {})
    );
    const missing: WorkflowEventRow = {
      ...deferred,
      id: 'deferred-without-path',
      workflow_run_id: 'bad',
      step_index: null,
      step_name: null,
      created_at: new Date().toISOString(),
    };
    const fixture = source([run('bad')], [missing]);
    const report = await readRunUsageReport(fixture.store, run('bad'));
    expect(report.coverage.usd.gaps.filter(gap => gap.reason === 'record_unreadable')).toEqual([
      { reason: 'record_unreadable' },
    ]);
  });

  it('expands matching child baselines using qualified nodes without adding child totals', async () => {
    const fixture = source([run('child')], [parentEvent(['child']), agentEvent('child')]);
    const report = await readRunUsageReport(fixture.store, run('parent'));
    expect(report.totals).toEqual({ usd: 0.25, inputTokens: 4, outputTokens: 2 });
    for (const metric of USAGE_METRICS) {
      expect(report.coverage[metric]).toEqual({
        state: 'complete',
        recordedNodes: 1,
        expectedNodes: 1,
        gaps: [],
      });
    }
  });

  it('refuses child attribution on every mismatched metric, never replaces the parent amount', async () => {
    const child = run('child', { total_cost_usd: 3, total_tokens_in: 40, total_tokens_out: 20 });
    const fixture = source([child], [parentEvent(['child']), agentEvent('child')]);
    const report = await readRunUsageReport(fixture.store, run('parent'));
    expect(report.totals).toEqual({ usd: 0.25, inputTokens: 4, outputTokens: 2 });
    for (const metric of USAGE_METRICS) {
      expect(report.coverage[metric].state).not.toBe('complete');
      expect(report.coverage[metric].gaps).toContainEqual({
        runId: 'child',
        path: 'children',
        reason: 'child_usage_mismatch',
      });
    }
  });

  it('names deleted children and retains already charged replaced children', async () => {
    const replaced = parentEvent(['old']);
    const current = parentEvent(['new']);
    const fixture = source([run('new')], [replaced, current, agentEvent('new')]);
    const report = await readRunUsageReport(
      fixture.store,
      run('parent', { total_cost_usd: 0.5, total_tokens_in: 8, total_tokens_out: 4 })
    );
    expect(report.totals.usd).toBe(0.5);
    expect(report.coverage.usd).toMatchObject({
      state: 'partial',
      recordedNodes: 1,
      expectedNodes: null,
    });
    expect(report.coverage.usd.gaps).toContainEqual({
      runId: 'old',
      path: 'children',
      reason: 'child_unavailable',
    });
  });

  it('does not invent an allocation for historical multi-child increments', async () => {
    const event = parentEvent([]);
    const { child_usage: _childUsage, ...legacy } = event.data;
    event.data = legacy;
    event.data.fan_out_outcome = { slots: [] };
    const fixture = source([], [event]);
    const report = await readRunUsageReport(fixture.store, run('parent'));
    expect(report.totals.usd).toBe(0.25);
    expect(report.coverage.usd.expectedNodes).toBeNull();
    expect(report.coverage.usd.gaps).toContainEqual({
      path: 'children',
      reason: 'scope_unattributed',
    });
  });

  it('reads a child a legacy completion names while recording a zero increment for it', async () => {
    const legacy: WorkflowEventRow = {
      id: 'legacy',
      workflow_run_id: 'parent',
      event_type: 'node_completed',
      step_name: 'children',
      step_index: null,
      created_at: new Date().toISOString(),
      data: {
        type: 'workflow',
        cost_usd: 0,
        tokens: { input: 0, output: 0 },
        child_run_id: 'child',
      },
    };
    const child = run('child', { total_cost_usd: 0, total_tokens_in: 0, total_tokens_out: 0 });
    const fixture = source(
      [child],
      [legacy, agentEvent('child', { costUsd: 0, tokens: { input: 0, output: 0 } })]
    );
    const report = await readRunUsageReport(
      fixture.store,
      run('parent', { total_cost_usd: 0, total_tokens_in: 0, total_tokens_out: 0 })
    );
    expect(report.coverage.usd).toEqual({
      state: 'complete',
      recordedNodes: 1,
      expectedNodes: 1,
      gaps: [],
    });
  });

  it('terminates a corrupt child cycle', async () => {
    const event = parentEvent(['parent']);
    const fixture = source([], [event]);
    const report = await readRunUsageReport(fixture.store, run('parent'));
    expect(report.coverage.usd.gaps).toContainEqual({
      path: 'children',
      reason: 'child_cycle',
    });
  });

  it('keeps convergent cycle reports independent of read order', async () => {
    const roots = [run('a'), run('b'), run('c'), run('d')];
    const fixture = source(roots, [
      parentEvent(['b'], 0.25, 'a'),
      parentEvent(['c'], 0.25, 'b'),
      parentEvent(['a'], 0.25, 'c'),
      parentEvent(['b'], 0.25, 'd'),
    ]);
    await readRunUsageReport(fixture.store, roots[0]);
    const last = await readRunUsageReport(fixture.store, roots[3]);
    expect(last.coverage.usd.gaps).toContainEqual({
      runId: 'b',
      path: 'children',
      reason: 'child_cycle',
    });
  });

  it('preserves readable own usage when a child batch rejects', async () => {
    const fixture = source([], [parentEvent(['missing'])]);
    fixture.store.getWorkflowRunsByIds = async () => {
      throw new Error('unavailable');
    };
    const report = await readRunUsageReport(fixture.store, run('parent'));
    expect(report.totals.usd).toBe(0.25);
    expect(report.coverage.usd.gaps).toContainEqual({
      runId: 'missing',
      path: 'children',
      reason: 'child_unavailable',
    });
  });

  it('keeps readable siblings when one child row rejects the batch', async () => {
    const fixture = source([run('good')], [parentEvent(['bad', 'good']), agentEvent('good')]);
    fixture.store.getWorkflowRunsByIds = async ids => {
      if (ids.includes('bad')) throw new Error('malformed child row');
      return [run('good')].filter(row => ids.includes(row.id));
    };
    const report = await readRunUsageReport(fixture.store, run('parent'));
    expect(report.totals.usd).toBe(0.25);
    expect(report.coverage.usd.recordedNodes).toBe(1);
    expect(report.coverage.usd.gaps).toContainEqual({
      runId: 'bad',
      path: 'children',
      reason: 'child_unavailable',
    });
  });

  it('does not certify a child inside an opaque authoritative instance', async () => {
    const leaf = parentEvent(['child']);
    leaf.step_name = 'fan__item__children';
    const wrapper: WorkflowEventRow = {
      id: 'wrapper',
      workflow_run_id: 'parent',
      step_name: 'fan__item',
      step_index: null,
      event_type: 'node_completed',
      created_at: '2026-11-25T00:00:00Z',
      data: {
        type: 'compose_fan_out_instance',
        cost_usd: 5,
        tokens: { input: 40, output: 20 },
        cost_scope: 'total',
      },
    };
    const fixture = source([run('child')], [leaf, wrapper, agentEvent('child')]);
    const report = await readRunUsageReport(
      fixture.store,
      run('parent', { total_cost_usd: 5, total_tokens_in: 40, total_tokens_out: 20 })
    );
    expect(report.totals.usd).toBe(5);
    expect(report.coverage.usd.state).not.toBe('complete');
    expect(report.coverage.usd.expectedNodes).toBeNull();
    expect(report.coverage.usd.gaps).toContainEqual({
      path: 'fan__item',
      reason: 'scope_unattributed',
    });
  });

  it('certifies a child baseline recorded after an opaque instance terminal', async () => {
    const before = parentEvent(['child']);
    before.step_name = 'fan__item__children';
    const wrapper: WorkflowEventRow = {
      id: 'wrapper',
      workflow_run_id: 'parent',
      step_name: 'fan__item',
      step_index: null,
      event_type: 'node_completed',
      created_at: '2026-11-25T00:00:00Z',
      data: {
        type: 'compose_fan_out_instance',
        cost_usd: 5,
        tokens: { input: 40, output: 20 },
        cost_scope: 'total',
      },
    };
    const after = parentEvent(['child']);
    after.id = 'after';
    after.step_name = 'fan__item__children';
    const fixture = source([run('child')], [before, wrapper, after, agentEvent('child')]);
    const report = await readRunUsageReport(
      fixture.store,
      run('parent', { total_cost_usd: 5.25, total_tokens_in: 44, total_tokens_out: 22 })
    );
    expect(report.coverage.usd.recordedNodes).toBe(1);
    expect(report.coverage.usd.gaps).toContainEqual({
      path: 'fan__item',
      reason: 'scope_unattributed',
    });
  });
});

describe('a run that has not ended', () => {
  const live = (id: string, fields: Partial<WorkflowRun> = {}): WorkflowRun => ({
    ...run(id, {}),
    status: 'running',
    ...fields,
  });
  const childOf = (parent: string, row: WorkflowRun): WorkflowRun => ({
    ...row,
    parent_run_id: parent,
    metadata: { ...row.metadata, parent_node_id: 'children' },
  });
  const nodeStarted = (runId: string): WorkflowEventRow => ({
    ...parentEvent([], 0, runId),
    id: `${runId}-started`,
    event_type: 'node_started',
    data: { type: 'workflow' },
  });
  const later = (row: WorkflowEventRow): WorkflowEventRow => ({ ...row, id: `${row.id}-later` });

  it('counts an ended and a live child of a working node, and the live one\u2019s own child', async () => {
    const parent = live('parent');
    const fixture = source(
      [
        parent,
        childOf('parent', run('ended')),
        childOf('parent', live('working')),
        childOf('working', live('grandchild')),
      ],
      [
        nodeStarted('parent'),
        agentEvent('ended'),
        agentEvent('working'),
        nodeStarted('working'),
        agentEvent('grandchild'),
      ]
    );
    const report = await readRunUsageReport(fixture.store, parent);
    expect(report.totals).toEqual({ usd: 0.75, inputTokens: 12, outputTokens: 6 });
    for (const metric of USAGE_METRICS)
      expect(report.coverage[metric]).toEqual({
        state: 'partial',
        recordedNodes: 3,
        expectedNodes: 3,
        gaps: [{ reason: 'run_not_ended' }],
      });
  });

  it('adds only what a child spent after its parent reported it', async () => {
    const parent = live('parent');
    const failed = { ...parentEvent(['child']), event_type: 'node_failed' as const };
    const fixture = source(
      [parent, childOf('parent', live('child'))],
      [failed, nodeStarted('parent'), agentEvent('child'), later(agentEvent('child'))]
    );
    const report = await readRunUsageReport(fixture.store, parent);
    expect(report.totals).toEqual({ usd: 0.5, inputTokens: 8, outputTokens: 4 });
    expect(report.coverage.usd.gaps).toEqual([{ reason: 'run_not_ended' }]);
  });

  it('names the working node when its children cannot be listed', async () => {
    const parent = live('parent');
    const fixture = source([parent], [agentEvent('parent'), nodeStarted('parent')]);
    fixture.store.findChildRuns = async () => {
      throw new Error('PRIVATE_ROW');
    };
    const before = logged().length;
    const report = await readRunUsageReport(fixture.store, parent);
    expect(report.totals.usd).toBe(0.25);
    expect(report.coverage.usd.state).toBe('partial');
    expect(report.coverage.usd.gaps).toEqual([
      { path: 'children', reason: 'child_unavailable' },
      { reason: 'run_not_ended' },
    ]);
    expect(logged().slice(before)).toContain('run_usage.child_list_unavailable');
    expect(logged().slice(before)).not.toContain('PRIVATE_ROW');
  });

  it('gives no figure from the last pause when its history cannot be read', async () => {
    const paused = { ...run('one'), status: 'paused' as const };
    const fixture = source([paused], []);
    fixture.store.listUsageHistories = async () => {
      throw new Error('database down');
    };
    const report = await readRunUsageReport(fixture.store, paused);
    expect(report.totals).toEqual({ usd: null, inputTokens: null, outputTokens: null });
    expect(report.coverage.usd).toMatchObject({
      state: 'unknown',
      gaps: [{ reason: 'history_unavailable' }, { reason: 'run_not_ended' }],
    });
  });

  it.each(['parent first', 'child first'])(
    'leaves an ended parent\u2019s report alone when its child was resumed on its own (%s)',
    async order => {
      const parent = run('parent');
      // Resumed: its row keeps the total of the pass its parent counted.
      const child = childOf('parent', { ...run('child'), status: 'running' });
      const fixture = source(
        [parent, child],
        [
          nodeStarted('parent'),
          parentEvent(['child']),
          agentEvent('child'),
          later(agentEvent('child')),
        ]
      );
      const roots = order === 'parent first' ? [parent, child] : [child, parent];
      const reports = await readRunUsageReports(fixture.store, roots);
      expect(reports.get('parent')?.totals.usd).toBe(0.25);
      expect(JSON.stringify(reports.get('parent'))).not.toContain('run_not_ended');
      expect(reports.get('child')?.totals.usd).toBe(0.5);
      expect(reports.get('child')?.coverage.usd.gaps).toEqual([{ reason: 'run_not_ended' }]);
    }
  );
});

describe('item usage', () => {
  it('sums the own-run totals once and leaves a missing run out of the sum, not the coverage', async () => {
    const roots = [run('one'), run('two')];
    const fixture = source(
      roots,
      roots.map(root => agentEvent(root.id))
    );
    const usage = await readItemUsage(fixture.store, roots, ['deleted']);
    expect(usage.reports.map(report => report.totals)).toEqual([
      { usd: 0.25, inputTokens: 4, outputTokens: 2 },
      { usd: 0.25, inputTokens: 4, outputTokens: 2 },
    ]);
    expect(usage.aggregate.totals).toEqual({ usd: 0.5, inputTokens: 8, outputTokens: 4 });
    expect(usage.aggregate.coverage.usd).toMatchObject({
      state: 'partial',
      recordedNodes: 2,
      expectedNodes: null,
    });
    expect(usage.aggregate.coverage.usd.gaps).toContainEqual({
      runId: 'deleted',
      reason: 'history_unavailable',
    });
  });

  it('reads an item whose every run is unreadable as unknown, not empty', async () => {
    const fixture = source([], []);
    const usage = await readItemUsage(fixture.store, [], ['gone']);
    expect(usage.aggregate.totals).toEqual({ usd: null, inputTokens: null, outputTokens: null });
    expect(usage.aggregate.coverage.usd).toMatchObject({
      state: 'unknown',
      recordedNodes: 0,
      expectedNodes: null,
      gaps: [{ runId: 'gone', reason: 'history_unavailable' }],
    });
  });

  it('sums each token axis on its own, so a run that recorded one axis keeps the item input', async () => {
    const both = run('both', { total_cost_usd: 0.25, total_tokens_in: 8, total_tokens_out: 2 });
    const inputOnly = run('input', { total_cost_usd: 0.25, total_tokens_in: 8 });
    const measured = { costUsd: 0.25, tokens: { input: 8, output: 2 } };
    const fixture = source(
      [both, inputOnly],
      [agentEvent('both', measured), agentEvent('input', measured)]
    );
    const usage = await readItemUsage(fixture.store, [both, inputOnly], []);
    expect(usage.reports[1].totals).toEqual({
      usd: 0.25,
      inputTokens: 8,
      outputTokens: null,
    });
    expect(usage.aggregate.totals).toEqual({ usd: 0.5, inputTokens: 16, outputTokens: 2 });
    expect(usage.aggregate.coverage.inputTokens).toEqual({
      state: 'complete',
      recordedNodes: 2,
      expectedNodes: 2,
      gaps: [],
    });
    expect(usage.aggregate.coverage.outputTokens.state).not.toBe('complete');
    expect(usage.reports[1].coverage.outputTokens.gaps).toContainEqual({
      reason: 'total_unavailable',
    });
  });

  it('sums the axis a run recorded and names the invalid one in the coverage', async () => {
    const single = run('one', { total_cost_usd: 0.25, total_tokens_in: 4, total_tokens_out: -1 });
    const fixture = source([single], [agentEvent('one')]);
    const usage = await readItemUsage(fixture.store, [single], []);
    expect(usage.reports[0].totals).toEqual({
      usd: 0.25,
      inputTokens: 4,
      outputTokens: null,
    });
    expect(usage.aggregate.totals).toEqual({ usd: 0.25, inputTokens: 4, outputTokens: null });
    expect(usage.aggregate.coverage.outputTokens.state).not.toBe('complete');
    expect(usage.reports[0].coverage.outputTokens.gaps).toContainEqual({
      reason: 'total_invalid',
    });
  });

  it('reports an admitted run that never started as not applicable, not unknown spend', async () => {
    const pending = { ...run('pending', {}), status: 'pending' as const };
    const fixture = source([pending], []);
    const usage = await readItemUsage(fixture.store, [pending], []);
    expect(usage.reports[0].coverage.usd.state).toBe('not_applicable');
    expect(usage.aggregate.totals).toEqual({ usd: null, inputTokens: null, outputTokens: null });
    expect(usage.aggregate.coverage.usd.state).toBe('not_applicable');
  });

  it('keeps a pending run unknown when its history cannot be read', async () => {
    const pending = { ...run('pending', {}), status: 'pending' as const };
    const store: RunUsageReadStore = {
      listUsageHistories: async () => {
        throw new Error('database down');
      },
      getWorkflowRunsByIds: async () => [],
      findChildRuns: async () => [],
    };
    const usage = await readItemUsage(store, [pending], []);
    expect(usage.reports[0].coverage.usd.state).toBe('unknown');
  });

  it('counts a start refused before execution as not started, so the item coverage stays known', async () => {
    const recorded = run('recorded');
    const refused = { ...run('refused', {}), status: 'cancelled' as const };
    const fixture = source([recorded], [agentEvent('recorded')]);
    const usage = await readItemUsage(fixture.store, [recorded, refused], []);
    expect(usage.reports[1].coverage.usd.state).toBe('not_applicable');
    expect(usage.aggregate.coverage.usd).toEqual({
      state: 'complete',
      recordedNodes: 1,
      expectedNodes: 1,
      gaps: [],
    });
  });

  it('keeps an unreadable record in a run that has not started, instead of erasing it', async () => {
    const pending = { ...run('pending', {}), status: 'pending' as const };
    const row = agentEvent('pending');
    row.step_name = null;
    const fixture = source([pending], [row]);
    const usage = await readItemUsage(fixture.store, [pending], []);
    expect(usage.reports[0].coverage.usd.state).toBe('unknown');
    expect(usage.reports[0].coverage.usd.gaps).toContainEqual({ reason: 'record_unreadable' });
    // The item cannot read as if the record were not there.
    expect(usage.aggregate.coverage.usd.state).toBe('unknown');
  });

  it('counts a start that failed at launch as not started, but not any other failed run without history', async () => {
    const recorded = run('recorded');
    const failed = (reason: string) => ({
      ...run('failed', { stop_reason: { reason } }),
      status: 'failed' as const,
    });
    const fixture = source([recorded], [agentEvent('recorded')]);
    const usdWith = async (other: WorkflowRun) =>
      (await readItemUsage(fixture.store, [recorded, other], [])).aggregate.coverage.usd.state;
    expect(await usdWith(failed('launch_failed'))).toBe('complete');
    expect(await usdWith(failed('node_error'))).toBe('partial');
  });

  it('keeps what a cancelled run recorded instead of calling it not started', async () => {
    const cancelled = { ...run('cancelled'), status: 'cancelled' as const };
    const fixture = source([cancelled], [agentEvent('cancelled')]);
    const usage = await readItemUsage(fixture.store, [cancelled], []);
    expect(usage.reports[0].totals).toEqual({ usd: 0.25, inputTokens: 4, outputTokens: 2 });
    expect(usage.reports[0].coverage.usd.state).toBe('complete');
  });

  it("does not add a child run's usage to the item total twice", async () => {
    const parent = run('parent', {
      total_cost_usd: 0.25,
      total_tokens_in: 4,
      total_tokens_out: 2,
    });
    const child = run('child', {
      parent_run_id: 'parent',
      total_cost_usd: 0.25,
      total_tokens_in: 4,
      total_tokens_out: 2,
    });
    const fixture = source([child], [parentEvent(['child']), agentEvent('child')]);
    const usage = await readItemUsage(fixture.store, [parent], []);
    expect(usage.aggregate.totals).toEqual({ usd: 0.25, inputTokens: 4, outputTokens: 2 });
    expect(usage.reports[0].coverage.usd).toMatchObject({
      state: 'complete',
      recordedNodes: 1,
      expectedNodes: 1,
    });
  });
});
