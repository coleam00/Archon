// @archon-test-isolated
import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { removeTempTree } from '@archon/paths/test-utils';
import * as paths from '@archon/paths';
import {
  readItemUsage,
  readRunUsageReport,
  USAGE_REPORT_EVENT_TYPES,
  type RunUsageReadStore,
} from './run-usage-read';
import { finishNodeExecution, newNodeInvocation, startNodeExecution } from './node-execution';
import { serializeDeferredNodeUsage, serializeNodeStateRecord } from './node-record-serialization';
import type { WorkflowRun } from './schemas/workflow-run';
import { makeRun, opsCwd } from './engine-contract-fixtures';

// `makeRun` gives each run a real checkout; this file removes it.
afterAll(() => removeTempTree(opsCwd()));
import type { WorkflowEventRow } from './schemas/workflow-event';
import { USAGE_METRICS } from './schemas/run-usage-report';

/**
 * Every warning the reader logs. The reader caches its logger on first use, so this file runs in
 * its own process (`@archon-test-isolated`): a shared process would either hand the reader the
 * real logger first or leak this `createLogger` spy into other tests.
 */
const loggedWarnings: Record<string, unknown>[] = [];
{
  const logger = paths.createLogger('test');
  spyOn(paths, 'createLogger').mockReturnValue(logger);
  spyOn(logger, 'warn').mockImplementation((...args: Parameters<typeof logger.warn>) => {
    loggedWarnings.push(args[0] as Record<string, unknown>);
  });
}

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

function source(runs: WorkflowRun[], events: WorkflowEventRow[]) {
  const calls: { ids: readonly string[]; eventTypes: readonly string[]; strict?: boolean }[] = [];
  const childBatches: string[][] = [];
  const store: RunUsageReadStore = {
    listEventsForRuns: async (ids, eventTypes, options) => {
      calls.push({ ids, eventTypes, strict: options?.strict });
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
      childBatches.push([...ids]);
      return runs.filter(row => ids.includes(row.id));
    },
  };
  return { store, calls, childBatches };
}

describe('strict usage history reads', () => {
  it('reads one root with strict filtered event reads, excludes provider streams and performs no writes', async () => {
    const root = run('one');
    const fixture = source([root], [agentEvent(root.id)]);
    const report = await readRunUsageReport(fixture.store, root);
    expect(fixture.calls).toEqual([
      { ids: ['one'], eventTypes: USAGE_REPORT_EVENT_TYPES, strict: true },
    ]);
    expect(fixture.calls[0].eventTypes).not.toContain('provider_event');
    expect(fixture.childBatches).toEqual([]);
    expect(report.coverage.usd.state).toBe('complete');
    for (const marker of ['PRIVATE_MESSAGE', 'PRIVATE_PROMPT', 'PRIVATE_SESSION', 'PRIVATE_OUTPUT'])
      expect(JSON.stringify(report)).not.toContain(marker);
  });

  it('preserves totals and records the run unavailable when its strict read fails', async () => {
    const root = run('one');
    const fixture = source([root], []);
    let attempts = 0;
    fixture.store.listEventsForRuns = async () => {
      attempts++;
      throw new Error('unavailable');
    };
    const report = await readRunUsageReport(fixture.store, root);
    expect(attempts).toBe(2);
    expect(report.totals.usd).toBe(0.25);
    expect(report.coverage.usd).toMatchObject({
      state: 'unknown',
      recordedNodes: 0,
      expectedNodes: null,
    });
    expect(report.coverage.usd.gaps).toContainEqual({ reason: 'history_unavailable' });
  });

  it('keeps a readable run when another run history fails its strict read', async () => {
    const fixture = source([run('bad'), run('good')], [agentEvent('good')]);
    fixture.store.listEventsForRuns = async (ids, _types, options) => {
      if (options?.strict && ids.includes('bad')) throw new SyntaxError('unreadable row');
      return new Map(ids.map(id => [id, id === 'good' ? [agentEvent('good')] : []]));
    };
    const good = await readRunUsageReport(fixture.store, run('good'));
    const bad = await readRunUsageReport(fixture.store, run('bad'));
    expect(good.coverage.usd.state).toBe('complete');
    expect(bad.coverage.usd.gaps).toContainEqual({
      reason: 'history_unavailable',
    });
  });

  it('keeps a readable referenced child when its sibling history fails', async () => {
    const parent = parentEvent(['bad', 'good'], 0.5);
    parent.data.tokens = { input: 8, output: 4 };
    const fixture = source([run('bad'), run('good')], [parent, agentEvent('good')]);
    fixture.store.listEventsForRuns = async (ids, _types, options) => {
      if (options?.strict && ids.includes('bad')) throw new SyntaxError('unreadable row');
      return new Map(
        ids.map(id => [id, id === 'parent' ? [parent] : id === 'good' ? [agentEvent('good')] : []])
      );
    };
    const report = await readRunUsageReport(
      fixture.store,
      run('parent', { total_cost_usd: 0.5, total_tokens_in: 8, total_tokens_out: 4 })
    );
    expect(report.coverage.usd).toMatchObject({ recordedNodes: 1, expectedNodes: null });
    expect(report.coverage.usd.gaps).toContainEqual({
      runId: 'bad',
      reason: 'history_unavailable',
    });
  });

  it('degrades only the run carrying malformed typed metadata, and logs why', async () => {
    const malformed = agentEvent('bad');
    malformed.data = { ...malformed.data, invocation: { invalid: true } };
    const fixture = source([run('bad'), run('good')], [malformed, agentEvent('good')]);
    const before = loggedWarnings.length;
    const bad = await readRunUsageReport(fixture.store, run('bad'));
    const good = await readRunUsageReport(fixture.store, run('good'));
    expect(bad.coverage.usd.gaps).toContainEqual({
      path: 'build',
      reason: 'record_unreadable',
    });
    expect(good.coverage.usd.state).toBe('complete');
    // A validation error names the field that failed and never its value, so it is logged whole.
    const warnings = loggedWarnings.slice(before);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ path: 'build', err: { name: 'ZodError' } });
  });

  it('keeps the text a store read error quotes out of its warnings', async () => {
    const root = run('one');
    const fixture = source([root], []);
    fixture.store.listEventsForRuns = async () => {
      throw new Error(
        'Failed to list events for runs: JSON Parse error: Unexpected identifier "PRIVATE_ROW"'
      );
    };
    const before = loggedWarnings.length;
    const report = await readRunUsageReport(fixture.store, root);
    expect(report.coverage.usd.gaps).toContainEqual({
      reason: 'history_unavailable',
    });
    const warnings = loggedWarnings.slice(before);
    expect(warnings).toHaveLength(2);
    for (const warning of warnings) {
      expect(warning).not.toHaveProperty('err');
      expect(warning).toMatchObject({ errorName: 'Error' });
    }
    expect(JSON.stringify(warnings)).not.toContain('PRIVATE_ROW');
  });

  it('keeps the text a child row error quotes out of its warnings', async () => {
    const fixture = source([], [parentEvent(['child'])]);
    fixture.store.getWorkflowRunsByIds = async () => {
      throw new Error(
        'Failed to get workflow runs by id: JSON Parse error: Unexpected identifier "PRIVATE_ROW"'
      );
    };
    const before = loggedWarnings.length;
    await readRunUsageReport(fixture.store, run('parent'));
    const warnings = loggedWarnings.slice(before);
    expect(warnings.map(warning => warning.err)).toEqual([undefined, undefined]);
    expect(JSON.stringify(warnings)).not.toContain('PRIVATE_ROW');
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
    expect(fixture.childBatches).toEqual([['child']]);
  });

  it('reads sibling children once, including repeated references', async () => {
    const event = parentEvent(['one', 'two'], 0.5);
    event.data.tokens = { input: 8, output: 4 };
    const fixture = source([run('one'), run('two')], [event, agentEvent('one'), agentEvent('two')]);
    const report = await readRunUsageReport(
      fixture.store,
      run('parent', { total_cost_usd: 0.5, total_tokens_in: 8, total_tokens_out: 4 })
    );
    expect(report.coverage.usd).toMatchObject({
      state: 'complete',
      recordedNodes: 2,
      expectedNodes: 2,
    });
    expect(fixture.childBatches).toEqual([['one', 'two']]);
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
    expect(fixture.childBatches).toEqual([['old', 'new']]);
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
    expect(fixture.childBatches).toEqual([['child']]);
    expect(report.coverage.usd).toEqual({
      state: 'complete',
      recordedNodes: 1,
      expectedNodes: 1,
      gaps: [],
    });
  });

  it('terminates corrupt child cycles without another database read', async () => {
    const event = parentEvent(['parent']);
    const fixture = source([], [event]);
    const report = await readRunUsageReport(fixture.store, run('parent'));
    expect(fixture.childBatches).toEqual([]);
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

describe('item usage', () => {
  it('sums the own-run totals once and leaves a missing run out of the sum, not the coverage', async () => {
    const roots = [run('one'), run('two')];
    const fixture = source(
      roots,
      roots.map(root => agentEvent(root.id))
    );
    const usage = await readItemUsage(fixture.store, roots, ['deleted']);
    expect(fixture.calls).toHaveLength(1);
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
      listEventsForRuns: async () => {
        throw new Error('database down');
      },
      getWorkflowRunsByIds: async () => [],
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

  it('reads the same item report with and without a start refused before execution', async () => {
    const recorded = run('recorded');
    const refused = { ...run('refused', {}), status: 'cancelled' as const };
    const fixture = source([recorded], [agentEvent('recorded')]);
    const without = await readItemUsage(fixture.store, [recorded], []);
    const withRefused = await readItemUsage(fixture.store, [recorded, refused], []);
    expect(withRefused.reports[1].coverage.usd.state).toBe('not_applicable');
    expect(withRefused.aggregate).toEqual(without.aggregate);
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
