// @archon-test-isolated
import { describe, expect, it, spyOn } from 'bun:test';
import * as paths from '@archon/paths';
import {
  limitFailure,
  nodeInvocationKey,
  parseNodeInvocationKey,
  readNodeRecordEvent,
  readDeferredNodeUsageEvent,
  readNodeRow,
} from './node-record-reader';
import { NODE_STATE_EVENT_TYPES } from './store';
import { nodeExecutionMetadataPayloadSchema } from './schemas/node-execution';

const metadata = {
  node: { id: 'build', kind: 'exec' as const, runtime: 'sh' as const },
  invocation: { id: 'inv-1', startedAt: '2026-09-22T10:00:00Z', loopPath: [] },
  attempt: { id: 'attempt-1', startedAt: '2026-09-22T10:00:00Z' },
  binding: {},
  timing: { startedAt: '2026-09-22T10:00:00Z' },
  spend: {
    tokens: { source: 'unavailable' as const, reason: 'not_applicable' as const },
    costUsd: { source: 'unavailable' as const, reason: 'not_applicable' as const },
    stopReason: { source: 'unavailable' as const, reason: 'not_applicable' as const },
    numTurns: { source: 'unavailable' as const, reason: 'not_applicable' as const },
  },
  accounting: 'node' as const,
};

/**
 * Every warning the reader logs. The reader caches its logger on first use, so this file runs
 * in its own process (`@archon-test-isolated`) and installs the spy before anything reads.
 */
const warnings: unknown[][] = [];
{
  const logger = paths.createLogger('test');
  spyOn(paths, 'createLogger').mockReturnValue(logger);
  spyOn(logger, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args);
  });
}

describe('readNodeRow', () => {
  const secret = 'PRIVATE_SECRET';
  const row = (data: unknown, step_name: string | null = 'build') => ({
    event_type: 'node_failed',
    step_name,
    data,
  });
  const incomplete = JSON.stringify({ node: metadata.node, error: secret });
  // A ZodError for this field quotes the value it received.
  const badEnum = JSON.stringify({ ...metadata, error: 'x', accounting: secret });
  it.each([
    ['not JSON', `{"error":"${secret}`, 'not_json', 'SyntaxError'],
    ['not a record', JSON.stringify(secret), 'not_record', 'TypeError'],
    ['incomplete metadata', incomplete, 'invalid', 'Error'],
    ['a value outside its enum', badEnum, 'invalid', 'ZodError'],
    // A store that hands back decoded data: the length is of its JSON text.
    ['a decoded record that fails its check', JSON.parse(incomplete), 'invalid', 'Error'],
  ] as const)(
    'a row whose data is %s is unreadable, with one text-free warning',
    (_, data, failure, errorName) => {
      const before = warnings.length;
      expect(readNodeRow('run-1', row(data))).toEqual({
        readable: false,
        path: 'build',
        failure,
      });
      expect(warnings.slice(before)).toEqual([
        [
          {
            errorName,
            runId: 'run-1',
            stepName: 'build',
            dataLength: typeof data === 'string' ? data.length : incomplete.length,
          },
          'workflow.event_data_unreadable',
        ],
      ]);
      expect(JSON.stringify(warnings)).not.toContain(secret);
    }
  );

  it('reads a readable row, and ignores a row that is not a node record, without a warning', () => {
    const before = warnings.length;
    const read = readNodeRow('run-1', row(JSON.stringify({ ...metadata, error: 'boom' })));
    expect(read.readable && read.record?.metadata?.lifecycle).toEqual({
      status: 'failed',
      error: 'boom',
    });
    expect(readNodeRow('run-1', row('{not json', null))).toEqual({
      readable: true,
      record: undefined,
    });
    expect(
      readNodeRow('run-1', { event_type: 'node_session_resumed', step_name: 'b', data: '{' })
    ).toEqual({ readable: true, record: undefined });
    expect(warnings.slice(before)).toEqual([]);
  });
});

describe('readNodeRecordEvent', () => {
  it('rejects each missing required payload field and each malformed present field', () => {
    const envelope = {
      workflow_run_id: 'run-1',
      step_name: 'build',
      event_type: 'node_completed',
    };
    for (const [key, schema] of Object.entries(nodeExecutionMetadataPayloadSchema.shape)) {
      if (!schema.isOptional()) {
        const partial: Record<string, unknown> = { ...metadata };
        delete partial[key];
        expect(() => readNodeRecordEvent({ ...envelope, data: partial })).toThrow(
          'metadata is incomplete'
        );
      }
      expect(() =>
        readNodeRecordEvent({ ...envelope, data: { ...metadata, [key]: null } })
      ).toThrow();
    }
  });

  it('reconstructs envelope-owned metadata without exposing malformed legacy usage', () => {
    const record = readNodeRecordEvent({
      workflow_run_id: 'run-1',
      step_name: 'group.build',
      event_type: 'node_completed',
      data: {
        ...metadata,
        runId: 'spoofed-run',
        path: 'spoofed-path',
        lifecycle: { status: 'failed', error: 'spoofed failure' },
        node_output: 'done',
        tokens: 'bad',
      },
    });
    expect(record?.metadata).toMatchObject({
      runId: 'run-1',
      path: 'group.build',
      lifecycle: { status: 'completed' },
    });
    expect(record?.data.node_output).toBe('done');
    expect(record?.metadata).not.toHaveProperty('node_output');
    expect(record?.metadata).not.toHaveProperty('tokens');
    expect(record?.data.tokens).toBeUndefined();
    expect(record?.rawUsage.tokens).toBe('bad');
  });

  it('keeps the totals of a current record whose request evidence cannot be read', () => {
    const envelope = { workflow_run_id: 'run-1', step_name: 'build', event_type: 'node_completed' };
    const value = { input: 10, output: 5, calls: 'bad' };
    const record = readNodeRecordEvent({
      ...envelope,
      data: {
        ...metadata,
        spend: { ...metadata.spend, tokens: { source: 'provider', value } },
        tokens: value,
      },
    });
    const expected = { input: 10, output: 5, callsPartial: true as const };
    expect(record?.metadata?.spend.tokens).toEqual({ source: 'provider', value: expected });
    expect(record?.rawUsage.tokens).toEqual(expected);
    // Unrelated malformed metadata still refuses the record.
    expect(() =>
      readNodeRecordEvent({
        ...envelope,
        data: {
          ...metadata,
          invocation: null,
          spend: { ...metadata.spend, tokens: { source: 'provider', value } },
        },
      })
    ).toThrow();
  });

  it('keeps a deferred usage row whose request evidence cannot be read', () => {
    const value = { input: 10, output: 5, calls: [{ input: 'x' }] };
    const spend = { ...metadata.spend, tokens: { source: 'provider', value } };
    const usage = readDeferredNodeUsageEvent({
      workflow_run_id: 'run-1',
      step_name: 'refine',
      event_type: 'node_deferred_usage',
      data: { spend, loopBaseline: spend, tokens: value },
    });
    const expected = {
      source: 'provider' as const,
      value: { input: 10, output: 5, callsPartial: true as const },
    };
    expect(usage?.data.spend?.tokens).toEqual(expected);
    expect(usage?.data.loopBaseline?.tokens).toEqual(expected);
    expect(usage?.rawUsage.tokens).toEqual(expected.value);
  });

  it('reads a failed row whose provider failure class is newer than this binary', () => {
    // A newer binary may persist a failure class this one does not know. The row still
    // reads with its failure kind, and only the unknown provider failure is dropped.
    const record = readNodeRecordEvent({
      workflow_run_id: 'run-1',
      step_name: 'build',
      event_type: 'node_failed',
      data: {
        ...metadata,
        error: 'provider could not start',
        failure_kind: 'fatal',
        provider_failure: { class: 'a_class_from_a_newer_binary', evidence: 'proxy_invalid' },
      },
    });
    expect(record?.metadata?.lifecycle).toEqual({
      status: 'failed',
      error: 'provider could not start',
      failureKind: 'fatal',
    });
  });

  it('does not fabricate metadata for historical or cache rows', () => {
    expect(
      readNodeRecordEvent({
        workflow_run_id: 'run-1',
        step_name: 'build',
        event_type: 'node_completed',
        data: { node_output: 'old' },
      })?.metadata
    ).toBeUndefined();
    expect(
      readNodeRecordEvent({
        workflow_run_id: 'run-1',
        step_name: 'build',
        event_type: 'node_skipped_prior_success',
        data: { node: metadata.node, node_output: 'cached' },
      })?.metadata
    ).toBeUndefined();
  });

  it('rejects partial typed metadata and keys invocations by loop lineage', () => {
    expect(() =>
      readNodeRecordEvent({
        workflow_run_id: 'run-1',
        step_name: 'build',
        event_type: 'node_started',
        data: { node: metadata.node },
      })
    ).toThrow('metadata is incomplete');
    expect(nodeInvocationKey('build', [{ groupId: 'loop', iteration: 2 }])).toBe(
      '["build",[{"groupId":"loop","iteration":2}]]'
    );
  });

  it('parses an invocation key back to its path and loop lineage', () => {
    const loopPath = [{ groupId: 'outer', iteration: 2 }];
    expect(parseNodeInvocationKey(nodeInvocationKey('outer.grp', loopPath))).toEqual({
      path: 'outer.grp',
      loopPath,
    });
    expect(() => parseNodeInvocationKey('{"path":"outer.grp"}')).toThrow();
  });
});

it('retains nested contracts and rejects malformed present authorization evidence', () => {
  const envelope = { workflow_run_id: 'r', step_name: 'p', event_type: 'node_completed' };
  expect(
    readNodeRecordEvent({ ...envelope, data: { declared_output_paths: [['a'], ['a', 'b']] } })?.data
      .declared_output_paths
  ).toEqual([['a'], ['a', 'b']]);
  expect(
    readNodeRecordEvent({ ...envelope, data: { declared_output_paths: [] } })?.data
      .declared_output_paths
  ).toEqual([]);
  for (const bad of [null, undefined, ['a'], [[]], [['a', 1]]]) {
    expect(() =>
      readNodeRecordEvent({ ...envelope, data: { declared_output_paths: bad } })
    ).toThrow();
  }
  expect(readNodeRecordEvent({ ...envelope, data: {} })?.data).not.toHaveProperty(
    'declared_output_paths'
  );
});

it('reads deferred accounting separately and retains malformed usage for diagnostics', () => {
  const envelope = {
    workflow_run_id: 'run-1',
    step_name: 'group.loop',
    event_type: 'node_deferred_usage',
    data: {
      invocation: metadata.invocation,
      attempt: metadata.attempt,
      accounting: 'node',
      cost_usd: 'bad',
      tokens: { input: 1, output: 2, cacheRead: 3 },
      node_output: 'ignored',
    },
  };
  const usage = readDeferredNodeUsageEvent(envelope);
  expect(usage?.path).toBe('group.loop');
  expect(usage?.data.tokens).toEqual({ input: 1, output: 2, cacheRead: 3 });
  expect(usage?.data.cost_usd).toBeUndefined();
  expect(usage?.rawUsage.costUsd).toBe('bad');
  expect(usage?.data.invocation).toEqual(metadata.invocation);
  expect(Object.keys(usage!.data).sort()).toEqual(['accounting', 'invocation', 'tokens']);
  expect(readNodeRecordEvent(envelope)).toBeUndefined();
  expect(readDeferredNodeUsageEvent({ ...envelope, event_type: 'node_started' })).toBeUndefined();
});

it.each([...NODE_STATE_EVENT_TYPES, 'node_deferred_usage'])(
  'rejects invalid present child attribution in %s',
  eventType => {
    const envelope = {
      workflow_run_id: 'parent',
      step_name: 'child',
      event_type: eventType,
      data: { child_usage: [{ childRunId: 'child', costUsd: 'bad' }] },
    };
    const read =
      eventType === 'node_deferred_usage' ? readDeferredNodeUsageEvent : readNodeRecordEvent;
    expect(() => read(envelope)).toThrow();
  }
);

describe('limitFailure', () => {
  const quota = {
    class: 'quota_exhausted',
    evidence: 'limit',
    resetAt: '2026-11-27T10:00:00.000Z',
  };
  const failed = (step: string, data: Record<string, unknown>) => ({ step_name: step, data });
  const work = { vendor: 'anthropic', source: 'archon', name: 'work' } as const;

  it("names the provider and credential the node's latest failure was bound to", () => {
    const events = new Map([
      [
        'run',
        [
          failed('implement', { provider: 'claude', provider_failure: quota }),
          failed('review', { provider: 'pi', provider_failure: quota }),
          failed('implement', {
            provider: 'claude',
            binding: { provider: 'claude', credential: work },
            provider_failure: quota,
          }),
          // An unrelated node that fails later does not change it.
          failed('report', { provider: 'pi', provider_failure: quota }),
        ],
      ],
    ]);
    expect(limitFailure(events, 'run', 'implement')).toEqual({
      provider: 'claude',
      credential: work,
    });
    // A record from before nodes named their credential names the provider only.
    expect(
      limitFailure(
        new Map([['run', [failed('implement', { provider: 'codex' })]]]),
        'run',
        'implement'
      )
    ).toEqual({ provider: 'codex' });
    // A record bound to no provider names none.
    expect(
      limitFailure(new Map([['run', [failed('implement', {})]]]), 'run', 'implement')
    ).toBeUndefined();
  });

  it('names the provider and credential a loop group recorded for the body failure it forwarded', () => {
    const events = new Map([
      [
        'run',
        [
          failed('refine.work', { provider: 'claude', provider_failure: quota }),
          failed('refine', {
            failure_provider: 'claude',
            failure_credential: work,
            provider_failure: quota,
          }),
        ],
      ],
    ]);
    expect(limitFailure(events, 'run', 'refine')).toEqual({ provider: 'claude', credential: work });
  });

  it('names no provider for a fan-out record that carries none, even when another record holds an equal limit', () => {
    const events = new Map([
      [
        'run',
        [
          failed('fan__a__work', { provider: 'claude', provider_failure: quota }),
          failed('fan', { provider_failure: quota }),
          failed('report', { provider: 'codex', provider_failure: quota }),
        ],
      ],
    ]);
    expect(limitFailure(events, 'run', 'fan')).toBeUndefined();
  });
});
