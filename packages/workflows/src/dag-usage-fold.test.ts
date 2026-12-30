// @archon-test-isolated
import { describe, expect, it, spyOn } from 'bun:test';
import * as paths from '@archon/paths';
import {
  countedUsage,
  foldUsageHistory,
  uncountedChildNodes,
  unsettledChildNodes,
} from './dag-usage-fold';
import { foldDagResumeSnapshot, type DagResumeEvent } from './dag-resume-snapshot';
import { finishNodeExecution, newNodeInvocation, startNodeExecution } from './node-execution';
import { serializeDeferredNodeUsage, serializeNodeStateRecord } from './node-record-serialization';

/**
 * Every warning the fold logs. The fold caches its logger on first use, so this file runs in
 * its own process (`@archon-test-isolated`): a warning in another file would otherwise hand the
 * fold the real logger before this spy is installed.
 */
const loggedWarnings: Record<string, unknown>[] = [];
{
  const logger = paths.createLogger('test');
  spyOn(paths, 'createLogger').mockReturnValue(logger);
  spyOn(logger, 'warn').mockImplementation((...args: Parameters<typeof logger.warn>) => {
    loggedWarnings.push(args[0] as Record<string, unknown>);
  });
}

const started = (path: string, provider = 'claude') =>
  startNodeExecution({
    runId: 'run',
    path,
    node: { id: path, kind: 'agent', source: { kind: 'inline', prompt: 'private-prompt' } },
    invocation: newNodeInvocation([{ groupId: 'rounds', iteration: 2 }]),
    provider,
    sessionId: 'private-session',
  });

describe('shared usage selection', () => {
  it('observes an unmetered attempt without changing numeric admission', () => {
    const start = started('review', 'codex');
    const failed = finishNodeExecution(start, { status: 'failed', error: 'private-error' }, {});
    const fold = foldUsageHistory([serializeNodeStateRecord(failed)], 'run');
    expect(fold.usageContributions).toHaveLength(1);
    expect(countedUsage(fold)).toEqual({
      costUsd: undefined,
      tokens: undefined,
      tokensUnknown: false,
      costPartial: true,
    });
    expect(fold.observations[0]).toMatchObject({
      path: 'review',
      nodeKind: 'agent',
      provider: 'codex',
      eventType: 'node_failed',
      invocationId: start.invocation.id,
      attemptId: start.attempt.id,
      loopPath: [{ groupId: 'rounds', iteration: 2 }],
      measurement: {
        tokens: { source: 'unavailable', reason: 'unknown' },
        costUsd: { source: 'unavailable', reason: 'unknown' },
      },
    });
  });

  it('keeps the node kind across a scheduled retry for a later usage-only row', () => {
    const start = startNodeExecution({
      runId: 'run',
      path: 'loop',
      node: {
        id: 'loop',
        kind: 'loop',
        loop: { prompt: 'Work', until_bash: 'true', max_iterations: 2, fresh_context: false },
      },
      invocation: newNodeInvocation(),
      provider: 'claude',
    });
    const interrupted = serializeDeferredNodeUsage(
      finishNodeExecution(
        start,
        { status: 'suspended', point: 'interactive_loop' },
        { costUsd: 0.1 }
      )
    );
    const fold = foldUsageHistory(
      [
        serializeNodeStateRecord(start),
        { step_name: 'loop', event_type: 'node_retry_scheduled', data: { nodeId: 'loop' } },
        interrupted,
      ],
      'run'
    );
    expect(fold.observations.at(-1)).toMatchObject({
      eventType: 'node_deferred_usage',
      nodeKind: 'loop',
    });
  });

  it('keeps no-spend observations outside the consumed numeric ledger', () => {
    const start = started('not-called');
    const failed = finishNodeExecution(
      start,
      { status: 'failed', error: 'configuration' },
      { providerNotCalled: true }
    );
    const fold = foldUsageHistory([serializeNodeStateRecord(failed)], 'run');
    expect(fold.usageContributions).toEqual([]);
    expect(fold.observations[0].measurement).toEqual({
      tokens: { source: 'unavailable', reason: 'not_applicable' },
      costUsd: { source: 'unavailable', reason: 'not_applicable' },
    });
  });

  it('preserves zero, retries and the existing duplicate-terminal charges', () => {
    const start = started('build');
    const failed = serializeNodeStateRecord(
      finishNodeExecution(
        start,
        { status: 'failed', error: 'private-error' },
        { costUsd: 0.25, tokens: { input: 4, output: 2 } }
      )
    );
    const next = started('build');
    const completed = serializeNodeStateRecord(
      finishNodeExecution(
        next,
        { status: 'completed' },
        { costUsd: 0, tokens: { input: 0, output: 0 } }
      )
    );
    const replay: DagResumeEvent = {
      step_name: 'build',
      event_type: 'node_skipped_prior_success',
      data: { type: 'agent', cost_usd: 900, tokens: { input: 900, output: 900 } },
    };
    const fold = foldUsageHistory([failed, failed, completed, replay], 'run');
    expect(countedUsage(fold)).toEqual({
      costUsd: 0.5,
      tokens: { input: 8, output: 4 },
      tokensUnknown: false,
      costPartial: false,
    });
    expect(fold.usageContributions).toHaveLength(3);
    expect(fold.usageContributions[2].costUsd).toBe(0);
    expect(fold.usageContributions[0].evidence?.attemptId).toBe(start.attempt.id);
    expect(fold.usageContributions[2].evidence?.attemptId).toBe(next.attempt.id);
    expect(fold.usageContributions[0].evidence).toBe(fold.observations[0]);
    expect(fold.observations[3].eventType).toBe('node_skipped_prior_success');
  });

  it('retains authoritative segment evidence without adding it twice', () => {
    const leaf = (path: string, costUsd: number, input: number): DagResumeEvent => ({
      step_name: path,
      event_type: 'node_completed',
      data: { type: 'agent', provider: 'claude', cost_usd: costUsd, tokens: { input, output: 1 } },
    });
    const fold = foldUsageHistory(
      [
        leaf('fan__item__nested__item__leaf', 0.25, 2),
        {
          step_name: 'fan__item__nested__item',
          event_type: 'node_completed',
          data: {
            type: 'compose_fan_out_instance',
            aggregate: true,
            cost_usd: 0.25,
            tokens: { input: 2, output: 1 },
          },
        },
        {
          step_name: 'fan__item',
          event_type: 'node_failed',
          data: {
            type: 'compose_fan_out_instance',
            aggregate: true,
            cost_usd: 0.25,
            tokens: { input: 2, output: 1 },
          },
        },
        leaf('fan__item__later', 0.5, 3),
        {
          step_name: 'group',
          event_type: 'node_completed',
          data: { type: 'loop_group', aggregate: true, cost_usd: 999 },
        },
      ],
      'run'
    );
    expect(countedUsage(fold).costUsd).toBe(0.75);
    expect(countedUsage(fold).tokens).toEqual({ input: 5, output: 2 });
    expect(fold.usageContributions.map(contribution => contribution.stepName)).toEqual([
      'fan__item',
      'fan__item__later',
    ]);
    const segment = fold.usageContributions[0].coveredContributions;
    expect(segment?.[0].stepName).toBe('fan__item__nested__item');
    expect(segment?.[0].coveredContributions?.[0].stepName).toBe('fan__item__nested__item__leaf');
    expect(fold.observations[0].nodeKind).toBe('agent');
    expect(fold.observations[0].measurement).toBeUndefined();
  });

  it('keeps charged and replaced child baselines with their parent paths', () => {
    const row = (path: string, childRunId: string, costUsd: number): DagResumeEvent => ({
      step_name: path,
      event_type: 'node_failed',
      data: { type: 'workflow', cost_usd: costUsd, child_usage: [{ childRunId, costUsd }] },
    });
    const fold = foldUsageHistory(
      [
        row('sub', 'old-child', 0.25),
        row('sub', 'new-child', 0.5),
        row('other-sub', 'old-child', 0.25),
      ],
      'run'
    );
    expect(countedUsage(fold).costUsd).toBe(1);
    expect([...fold.reportedChildUsage.keys()]).toEqual(['old-child', 'new-child']);
    expect([...(fold.childUsagePaths.get('old-child') ?? [])]).toEqual(['sub', 'other-sub']);
    expect(fold.reportedChildUsage.get('old-child')?.costUsd).toBe(0.25);
  });

  it('replaces a carried loop baseline while retaining deferred measurement provenance', () => {
    const start = startNodeExecution({
      runId: 'run',
      path: 'loop',
      node: {
        id: 'loop',
        kind: 'loop',
        loop: {
          prompt: 'private-prompt',
          until_bash: 'true',
          max_iterations: 2,
          fresh_context: false,
        },
      },
      invocation: newNodeInvocation(),
      provider: 'claude',
    });
    const failed = finishNodeExecution(
      start,
      { status: 'failed', error: 'private-error', failureKind: 'config' },
      { costUsd: 0.25, tokens: { input: 2, output: 1 }, costPartial: true }
    );
    const deferred = serializeDeferredNodeUsage(
      finishNodeExecution(
        start,
        { status: 'suspended', point: 'interactive_loop' },
        { costUsd: 0.5, tokens: { input: 3, output: 2 } }
      )
    );
    const fold = foldUsageHistory([serializeNodeStateRecord(failed), deferred], 'run');
    expect(countedUsage(fold)).toEqual({
      costUsd: 0.5,
      tokens: { input: 3, output: 2 },
      tokensUnknown: false,
      costPartial: false,
    });
    expect(fold.usageContributions).toHaveLength(1);
    expect(fold.usageContributions[0].loopBaseline).toBeUndefined();
    expect(fold.usageContributions[0].evidence).toMatchObject({
      nodeKind: 'loop',
      eventType: 'node_deferred_usage',
      invocationId: start.invocation.id,
      measurement: { costUsd: { source: 'provider', value: 0.5 } },
    });
    expect(fold.usageContributions[0].evidence?.provider).toBeUndefined();
    expect(fold.usageContributions[0].evidence?.attemptId).toBeUndefined();
  });

  it('projects only usage identities and gross measurement evidence', () => {
    const start = started('build');
    const record = finishNodeExecution(
      start,
      { status: 'completed' },
      {
        costUsd: 0.25,
        costPartial: true,
        tokens: {
          input: 2,
          output: 1,
          cachePartial: true,
          callsPartial: true,
          calls: [
            {
              model: 'private-model',
              responseId: 'private-response',
              input: 2,
              output: 1,
            },
          ],
        },
        output: { text: 'private-output', structured: { message: 'private-structured-output' } },
        sessionId: 'private-new-session',
      }
    );
    const fold = foldUsageHistory([serializeNodeStateRecord(record)], 'run');
    const json = JSON.stringify(fold.observations);
    for (const marker of [
      'private-prompt',
      'private-output',
      'private-structured-output',
      'private-session',
      'private-new-session',
      'private-model',
      'private-response',
    ])
      expect(json).not.toContain(marker);
    expect(fold.observations[0].measurement).toEqual({
      tokens: {
        source: 'provider',
        value: { input: 2, output: 1, cachePartial: true, callsPartial: true },
      },
      costUsd: { source: 'provider', value: 0.25, partial: true },
    });
  });

  it('uses the pure selection without reading output spills', async () => {
    const rows: DagResumeEvent[] = [
      {
        step_name: 'build',
        event_type: 'node_completed',
        data: {
          type: 'agent',
          node_output: 'private-output',
          cost_usd: 0.25,
          tokens: { input: 2, output: 1 },
        },
      },
    ];
    const pure = countedUsage(foldUsageHistory(rows, 'run'));
    expect(pure.costUsd).toBe(0.25);
    expect(pure.tokens).toEqual({ input: 2, output: 1 });
    const snapshot = await foldDagResumeSnapshot(rows, 'run');
    expect(snapshot.costUsd).toBe(pure.costUsd);
    expect(snapshot.tokens).toEqual(pure.tokens);
    expect(snapshot.tokensUnknown).toBe(pure.tokensUnknown);
    expect(snapshot.costPartial).toBe(pure.costPartial);
    expect(snapshot.completedNodeOutputs.get('build')?.output).toBe('private-output');
  });

  it('drops and warns about a negative node cost', () => {
    const before = loggedWarnings.length;
    const fold = foldUsageHistory(
      [
        {
          step_name: 'build',
          event_type: 'node_completed',
          data: { type: 'agent', cost_usd: -0.5, tokens: { input: 2, output: 1 } },
        },
      ],
      'run'
    );
    expect(countedUsage(fold).costUsd).toBeUndefined();
    expect(loggedWarnings.slice(before)).toEqual([
      expect.objectContaining({ stepName: 'build', costType: 'number' }),
    ]);
  });

  it.each([
    { saved: -0.5, baseline: { source: 'unavailable', reason: 'invalid' } },
    { saved: 0, baseline: { source: 'provider', value: 0 } },
    { saved: 0.1, baseline: { source: 'provider', value: 0.1 } },
  ])(
    'restores a saved loop cost of $saved as a baseline only when it counts',
    ({ saved, baseline }) => {
      const failed = finishNodeExecution(
        startNodeExecution({
          runId: 'run',
          path: 'loop',
          node: {
            id: 'loop',
            kind: 'loop',
            loop: { prompt: 'p', until_bash: 'true', max_iterations: 2, fresh_context: false },
          },
          invocation: newNodeInvocation(),
          provider: 'claude',
        }),
        { status: 'failed', error: 'private-error', failureKind: 'config' },
        { costUsd: 0.25 }
      );
      // An older writer stored any finite cost.
      const stored = {
        ...failed,
        spend: { ...failed.spend, costUsd: { source: 'provider' as const, value: saved } },
      };
      const fold = foldUsageHistory([serializeNodeStateRecord(stored)], 'run');
      expect(fold.usageContributions[0].loopBaseline?.spend.costUsd).toEqual(baseline);
    }
  );

  it('marks cost partial and names the node for an unreadable usage row of either kind', async () => {
    const measured = serializeNodeStateRecord(
      finishNodeExecution(
        startNodeExecution({
          runId: 'run',
          path: 'build',
          node: {
            id: 'build',
            kind: 'agent',
            source: { kind: 'inline', prompt: 'PRIVATE_PROMPT' },
          },
          invocation: newNodeInvocation(),
          provider: 'claude',
        }),
        { status: 'completed' },
        { costUsd: 0.25, tokens: { input: 4, output: 2 } }
      )
    );
    // Text a user wrote: malformed JSON, whose parse error quotes it, and a JSON string literal,
    // which is not a record and must not be parsed a second time.
    const cases = [
      { data: '{"output":"PRIVATE_OUTPUT', errorName: 'SyntaxError' },
      { data: JSON.stringify('{"output":"PRIVATE_OUTPUT'), errorName: 'TypeError' },
    ];
    for (const eventType of ['node_completed', 'node_deferred_usage']) {
      for (const { data, errorName } of cases) {
        const unreadable = { step_name: 'review', event_type: eventType, data };
        const before = loggedWarnings.length;
        const fold = foldUsageHistory([measured, unreadable], 'run');
        expect(countedUsage(fold)).toMatchObject({ costUsd: 0.25, costPartial: true });
        expect(fold.unreadable).toEqual([{ path: 'review' }]);
        const warnings = loggedWarnings.slice(before);
        expect(warnings).toEqual([
          { errorName, runId: 'run', stepName: 'review', dataLength: data.length },
        ]);
        expect(JSON.stringify(warnings)).not.toContain('PRIVATE_OUTPUT');
      }
    }
  });

  // A node row that is not JSON and one whose record fails its check mean one thing to resume:
  // the node is not completed, so a resume by hand runs it again, and cost is partial. Each row
  // warns once, though the snapshot folds it for usage and for node state.
  it.each([
    ['not JSON', '{"node_output":"PRIVATE_OUTPUT'],
    ['an invalid record', { spend: {}, node_output: 'PRIVATE_OUTPUT' }],
  ])('a completion that is %s is not completed for resume, with one warning', async (_, data) => {
    const row: DagResumeEvent = { step_name: 'build', event_type: 'node_completed', data };
    const fold = foldUsageHistory([row], 'run');
    expect(fold.unreadable).toEqual([{ path: 'build' }]);
    expect(countedUsage(fold).costPartial).toBe(true);
    const before = loggedWarnings.length;
    const snapshot = await foldDagResumeSnapshot([row], 'run');
    expect(snapshot.completedNodeOutputs.has('build')).toBe(false);
    expect(snapshot.costPartial).toBe(true);
    expect(loggedWarnings.slice(before)).toHaveLength(1);
    expect(JSON.stringify(loggedWarnings)).not.toContain('PRIVATE_OUTPUT');
  });

  it('an unreadable row a readable completion supersedes only marks cost partial', async () => {
    const completed = serializeNodeStateRecord(
      finishNodeExecution(started('build'), { status: 'completed' }, { costUsd: 0.25 })
    );
    const snapshot = await foldDagResumeSnapshot(
      [
        { step_name: 'build', event_type: 'node_failed', data: '{"error":' },
        { ...completed, data: { ...completed.data, node_output: 'done' } },
      ],
      'run'
    );
    expect(snapshot.completedNodeOutputs.has('build')).toBe(true);
    expect(snapshot.costPartial).toBe(true);
  });
});

describe('a deferred row that accounts for the children of an unsettled node', () => {
  const start = {
    event_type: 'node_started',
    step_name: 'sub',
    data: { type: 'workflow' },
  } as const;
  const accounted = (child_usage: { childRunId: string; costUsd?: number }[], cost_usd?: number) =>
    ({
      event_type: 'node_deferred_usage',
      step_name: 'sub',
      data: { child_usage, cost_usd },
    }) as const;

  it('counts its spend, sets the child baseline and leaves the node unsettled', () => {
    const fold = foldUsageHistory(
      [start, accounted([{ childRunId: 'child', costUsd: 0.02 }], 0.02)],
      'run'
    );
    expect(countedUsage(fold).costUsd).toBe(0.02);
    expect(fold.reportedChildUsage.get('child')?.costUsd).toBe(0.02);
    expect(fold.childUsagePaths.get('child')).toEqual(new Set(['sub']));
    expect([...unsettledChildNodes(fold)]).toEqual(['sub']);
  });

  it.each([
    ['no such row', [start], ['sub']],
    ['a row that names no child', [start, accounted([])], []],
    ['a start after the row', [start, accounted([]), start], ['sub']],
  ])('with %s, the uncounted nodes are as expected', (_label, rows, uncounted) => {
    expect([...uncountedChildNodes(foldUsageHistory(rows, 'run'))]).toEqual(uncounted);
  });
});
