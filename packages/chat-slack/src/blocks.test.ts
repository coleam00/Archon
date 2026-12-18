import { describe, expect, test } from 'bun:test';

import {
  buildNoticeTerminalBlocks,
  buildStatusBlocks,
  formatCostFooter,
  type RunSnapshot,
} from './blocks';

describe('formatCostFooter', () => {
  test('returns null when cost is undefined and tokens are zero', () => {
    expect(formatCostFooter({ tokens: { input: 0, output: 0 } })).toBeNull();
  });

  test('formats tokens using explicit total when provided', () => {
    expect(formatCostFooter({ tokens: { input: 0, output: 0, total: 12345 } })).toBe(
      '_12.3k tokens_'
    );
  });

  test('formats millions with M suffix', () => {
    expect(formatCostFooter({ tokens: { input: 1_200_000, output: 800_000 } })).toBe(
      '_2.0M tokens_'
    );
  });

  test('combines cost, tokens, and stopReason', () => {
    expect(
      formatCostFooter({
        cost: 0.1234,
        tokens: { input: 5000, output: 7500 },
        stopReason: 'end_turn',
      })
    ).toBe('_cost: $0.1234 · 12.5k tokens · stop: end_turn_');
  });
});

describe('buildStatusBlocks', () => {
  const startedAt = 1_000_000;

  function snapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
    return {
      runId: 'a1b2c3d4-zzzz',
      workflowName: 'assist',
      startedAt,
      status: 'running',
      nodes: [],
      ...overrides,
    };
  }

  test('running snapshot includes Cancel button and elapsed time', () => {
    const { blocks } = buildStatusBlocks(snapshot(), startedAt + 12_345);
    const header = (blocks[0] as { text: { text: string } }).text.text;
    expect(header).toContain('Workflow running');
    expect(header).toContain('`assist`');
    expect(header).toContain('`a1b2c3d4`');
    expect(header).toContain('12s');

    const last = blocks[blocks.length - 1] as {
      type: string;
      block_id?: string;
      elements?: Array<{ action_id: string }>;
    };
    expect(last.type).toBe('actions');
    expect(last.block_id).toBe('run-controls:a1b2c3d4-zzzz');
    expect(last.elements?.[0]?.action_id).toBe('cancel:a1b2c3d4-zzzz');
  });

  test('renders node list with state glyphs', () => {
    const { blocks } = buildStatusBlocks(
      snapshot({
        nodes: [
          { nodeId: 'a', nodeName: 'plan', state: 'completed', durationMs: 4000 },
          { nodeId: 'b', nodeName: 'review', state: 'running' },
          { nodeId: 'c', nodeName: 'apply', state: 'pending' },
          { nodeId: 'd', nodeName: 'verify', state: 'failed', error: 'boom' },
          { nodeId: 'e', nodeName: 'cleanup', state: 'skipped' },
        ],
      }),
      startedAt + 5000
    );
    const nodeBlock = blocks[1] as { text: { text: string } };
    const text = nodeBlock.text.text;
    expect(text).toContain(':white_check_mark: `plan`');
    expect(text).toContain('4s');
    expect(text).toContain(':hourglass_flowing_sand: `review`');
    expect(text).toContain(':white_circle: `apply`');
    expect(text).toContain(':x: `verify`');
    expect(text).toContain('boom');
    expect(text).toContain(':fast_forward: `cleanup`');
  });

  test('terminal snapshot labels execution and contradictory authored outcome separately', () => {
    const { blocks, fallbackText } = buildStatusBlocks(
      snapshot({
        status: 'completed',
        outcome: { kind: 'value', value: 'failed' },
      }),
      startedAt + 1000
    );
    const header = (blocks[0] as { text: { text: string } }).text.text;
    expect(header).toContain('*Execution status:* `completed`');
    expect(header).toContain('*Authored outcome:* `failed`');
    expect(fallbackText).toContain('authored outcome: failed');
  });

  test('a long named outcome stays within the Slack text limit', () => {
    const long = 'x'.repeat(5000);
    const status = buildStatusBlocks(
      snapshot({ status: 'completed', outcome: { kind: 'value', value: long } }),
      startedAt + 1000
    );
    const notice = buildNoticeTerminalBlocks({
      type: 'terminal',
      runId: 'run-1',
      workflowName: 'assist',
      status: 'completed',
      completedOutcome: long,
    });
    const texts: string[] = [];
    JSON.stringify([...status.blocks, ...notice.blocks], (key, value: unknown) => {
      if (key === 'text' && typeof value === 'string') texts.push(value);
      return value;
    });
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) expect(text.length).toBeLessThanOrEqual(3000);
    expect(status.fallbackText.length).toBeLessThanOrEqual(3000);
    expect(notice.fallbackText.length).toBeLessThanOrEqual(3000);
  });

  test('distinguishes an unavailable authored outcome from an undeclared outcome', () => {
    const { blocks, fallbackText } = buildStatusBlocks(
      snapshot({
        status: 'completed',
        outcome: { kind: 'read_failed' },
      }),
      startedAt + 1000
    );
    const header = (blocks[0] as { text: { text: string } }).text.text;
    expect(header).toContain('*Authored outcome:* unavailable — failed to read persisted run');
    expect(fallbackText).toContain('authored outcome: unavailable — failed to read persisted run');
  });

  test('terminal failed snapshot shows reason, led by the recorded failure kind', () => {
    const { blocks } = buildStatusBlocks(
      snapshot({
        status: 'failed',
        failureReason: 'Type error in plan node',
        failureKind: 'schema_unmet',
        nodes: [
          {
            nodeId: 'p',
            nodeName: 'plan',
            state: 'failed',
            error: 'Type error in plan node',
            failureKind: 'schema_unmet',
          },
        ],
      }),
      startedAt + 1000
    );
    const ctx = blocks.find(b => (b as { type: string }).type === 'context') as {
      elements: Array<{ text: string }>;
    };
    expect(ctx.elements[0]?.text).toContain('reason: (schema_unmet) Type error in plan node');
    const nodeLines = blocks
      .map(b => (b as { text?: { text: string } }).text?.text ?? '')
      .find(text => text.includes('`plan`'));
    expect(nodeLines).toContain('`plan` — (schema_unmet) Type error in plan node');
  });

  test('a recorded failure kind shows even when no error text arrived', () => {
    const { blocks } = buildStatusBlocks(
      snapshot({
        status: 'failed',
        failureKind: 'schema_unmet',
        nodes: [{ nodeId: 'p', nodeName: 'plan', state: 'failed', failureKind: 'schema_unmet' }],
      }),
      startedAt + 1000
    );
    const ctx = blocks.find(b => (b as { type: string }).type === 'context') as {
      elements: Array<{ text: string }>;
    };
    expect(ctx.elements[0]?.text).toContain('reason: (schema_unmet)');
    const nodeLine = blocks
      .map(b => (b as { text?: { text: string } }).text?.text ?? '')
      .find(text => text.includes('`plan`'));
    expect(nodeLine).toContain('`plan` — (schema_unmet)');
  });

  test('terminal cancelled snapshot also surfaces reason', () => {
    const { blocks } = buildStatusBlocks(
      snapshot({
        status: 'cancelled',
        failureReason: 'user clicked cancel',
      }),
      startedAt + 1000
    );
    const ctx = blocks.find(b => (b as { type: string }).type === 'context') as {
      elements: Array<{ text: string }>;
    };
    expect(ctx.elements[0]?.text).toContain('reason: user clicked cancel');
  });
});
