// @archon-test-isolated
import { describe, test, expect } from 'bun:test';
import { parse as parseYaml } from 'yaml';
import { execFileAsync } from '@archon/git';
import {
  isLoopGroupNode,
  loopGroupOutputNodes,
  LOOP_GROUP_NODE_AI_FIELDS,
  dagNodeSchema,
} from './schemas';
import type { DagNode } from './schemas';
import { nodeDescriptorSchema } from './schemas/node-execution';
import { validationError } from './schema-test-utils';

describe('dagNodeSchema — retry', () => {
  test.each([
    { prompt: 'Work' },
    { command: 'work' },
    { bash: 'true' },
    { script: 'work', runtime: 'bun' },
  ])('preserves ordinary retry constraints for %j', mode => {
    for (const delay_ms of [0, 17, 999]) {
      expect(
        dagNodeSchema.safeParse({ id: 'work', ...mode, retry: { max_attempts: 1, delay_ms } })
          .success
      ).toBe(false);
    }
    const retry = { max_attempts: 1, delay_ms: 1000, on_error: 'all' } as const;
    const node = dagNodeSchema.parse({ id: 'work', ...mode, retry });
    expect('retry' in node && node.retry).toEqual(retry);
  });
});

describe('dagNodeSchema — loop', () => {
  test('parses a loop with a recursive body', () => {
    const result = dagNodeSchema.parse({
      id: 'grp',
      loop: {
        until_bash: 'true',
        max_iterations: 5,
        fresh_context: false,
        nodes: [
          { id: 'a', prompt: 'do a', depends_on: [] },
          { id: 'b', bash: 'echo hi', depends_on: ['a'] },
        ],
      },
    });
    expect(isLoopGroupNode(result as DagNode)).toBe(true);
    const grp = result as { loop_group?: { nodes: unknown[] } };
    expect(grp.loop_group?.nodes).toHaveLength(2);
  });

  test('loop + prompt are mutually exclusive', () => {
    const error = validationError(
      dagNodeSchema.safeParse({
        id: 'grp',
        prompt: 'inline',
        loop: { until_bash: 'true', max_iterations: 3, nodes: [{ id: 'x', prompt: 'x' }] },
      })
    );
    expect(error.issues[0].message).toContain('mutually exclusive');
    expect(error.issues[0].message).toContain('loop');
  });

  test.each(
    Object.entries({
      retry: { max_attempts: 2, delay_ms: 1000 },
      idle_timeout: 1000,
      allowed_tools: [],
      denied_tools: ['WebFetch'],
      pi: { interactive: false },
    })
  )('refuses %s, a setting of the turn, on the loop', (field, value) => {
    const error = validationError(
      dagNodeSchema.safeParse({
        id: 'grp',
        [field]: value,
        loop: { until_bash: 'true', max_iterations: 3, nodes: [{ id: 'x', prompt: 'x' }] },
      })
    );
    expect(error.issues.some(issue => issue.path[0] === field)).toBe(true);
  });

  test('loop requires at least one body node', () => {
    const error = validationError(
      dagNodeSchema.safeParse({
        id: 'grp',
        loop: { until_bash: 'true', max_iterations: 3, nodes: [] },
      })
    );
    expect(error.issues.some(i => i.message.includes('at least one node'))).toBe(true);
  });

  test.each([undefined, '', '   '])('refuses the stop check %j', until_bash => {
    const error = validationError(
      dagNodeSchema.safeParse({
        id: 'grp',
        loop: { until_bash, max_iterations: 3, nodes: [{ id: 'x', prompt: 'x' }] },
      })
    );
    expect(error.issues.map(issue => issue.path)).toContainEqual(['loop', 'until_bash']);
  });

  test('keeps a multiline stop check as written', () => {
    const until_bash = '  set -e\n  test -f x\n';
    const node = dagNodeSchema.parse({
      id: 'grp',
      loop: { max_iterations: 3, until_bash, nodes: [{ id: 'x', bash: 'echo hi' }] },
    });
    expect(node).toMatchObject({ loop_group: { until_bash } });
  });

  test('nested loop body parses (loop inside loop)', () => {
    const result = dagNodeSchema.parse({
      id: 'outer',
      loop: {
        until_bash: 'true',
        max_iterations: 3,
        nodes: [
          {
            id: 'inner',
            loop: {
              until_bash: 'true',
              max_iterations: 2,
              nodes: [{ id: 'inner-work', prompt: 'work', depends_on: [] }],
            },
            depends_on: [],
          },
        ],
      },
    });
    if (result.kind !== 'loop_group') throw new Error('Expected outer loop group');
    const inner = result.loop_group.nodes[0];
    if (inner?.kind !== 'loop_group') throw new Error('Expected inner loop group');
    expect(isLoopGroupNode(inner)).toBe(true);
    expect(inner.loop_group.nodes).toHaveLength(1);
  });
});

describe('loopGroupOutputNodes', () => {
  const body = (sink: Record<string, unknown>): DagNode[] =>
    [
      { id: 'work', bash: 'echo work' },
      { ...sink, id: 'end', depends_on: ['work'] },
    ].map(n => dagNodeSchema.parse(n) as DagNode);
  const outputIds = (sink: Record<string, unknown>): string[] =>
    loopGroupOutputNodes(body(sink)).map(n => n.id);

  test('reads past a sink that asks a human to the work it depends on', () => {
    expect(outputIds({ wait: { attention: 'Check it.' } })).toEqual(['work']);
  });

  test('keeps any other wait as the output, as before #4043', () => {
    expect(outputIds({ wait: { duration_ms: 1 } })).toEqual(['end']);
    expect(outputIds({ wait: { event: 'checks.complete', deadline_ms: 1 } })).toEqual(['end']);
  });
});

/**
 * The YAML a refusal prints, as the author's node. Body nodes that need no change print as a
 * comment with their id, so the test puts them back the way an author would.
 */
function printedNode(message: string, unchanged: Record<string, unknown>[]): unknown {
  const yaml = message
    .slice(message.indexOf('- id:'))
    .replace(/# node '(.*?)' as it is now/g, (_mark, id: string) => {
      const node = unchanged.find(candidate => candidate.id === id);
      return `- ${JSON.stringify(node)}`;
    });
  const [node] = parseYaml(yaml) as unknown[];
  return node;
}

describe('the loop forms that were removed', () => {
  const output_format = {
    type: 'object',
    properties: { done: { type: 'boolean' } },
    required: ['done'],
  };
  const body = { id: 'work', prompt: 'x' };
  const until_bash = 'true';

  test.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    [
      'loop_group',
      { model: 'sonnet', loop_group: { max_iterations: 2, until_bash, nodes: [body] } },
      {
        kind: 'loop_group',
        model: 'sonnet',
        loop_group: { max_iterations: 2, until_bash, nodes: [{ id: 'work' }] },
      },
    ],
    [
      'loop_group with a loop.prompt in its body',
      {
        loop_group: {
          max_iterations: 2,
          until_bash,
          nodes: [body, { id: 'inner', loop: { prompt: 'again', until_bash, max_iterations: 3 } }],
        },
      },
      { loop_group: { nodes: [{ id: 'work' }, { loop_group: { nodes: [{ id: 'step' }] } }] } },
    ],
    [
      'loop.prompt',
      {
        depends_on: ['plan'],
        provider: 'claude',
        denied_tools: ['WebFetch'],
        mcp: 'mcp.json',
        context: 'fresh',
        retry: { max_attempts: 1, delay_ms: 0 },
        loop: { prompt: 'Last: $LOOP_PREV_OUTPUT', until_bash, max_iterations: 2 },
      },
      {
        depends_on: ['plan'],
        provider: 'claude',
        loop_group: {
          nodes: [
            {
              id: 'step',
              source: { kind: 'inline', prompt: 'Last: $LOOP_PREV.step.output' },
              denied_tools: ['WebFetch'],
              mcp: 'mcp.json',
              retry: { max_attempts: 1, delay_ms: 1000 },
            },
          ],
        },
      },
    ],
    [
      'loop.command',
      { id: 'step', loop: { command: 'go', until_bash, max_iterations: 2 } },
      { loop_group: { nodes: [{ id: 'turn', source: { kind: 'command', name: 'go' } }] } },
    ],
    [
      'loop.until_field',
      { output_format, loop: { prompt: 'p', until_field: 'done', max_iterations: 2 } },
      { loop_group: { nodes: [{ id: 'step', output_format }] } },
    ],
  ])('%s does not load, and the node its error prints does', (_form, fields, loaded) => {
    const error = validationError(dagNodeSchema.safeParse({ id: 'rounds', ...fields }));
    const printed = printedNode(error.issues[0]?.message ?? '', [body]);
    const node = dagNodeSchema.parse(printed);
    expect(node).toMatchObject(loaded);
    // A scalar `context` did nothing on the old loop; on the turn it would change its session.
    if (node.kind === 'loop_group')
      expect(node.loop_group.nodes.every(inner => !('context' in inner))).toBe(true);
  });

  test('until_field joined with until_bash stops on the field alone, or on the old check', async () => {
    const error = validationError(
      dagNodeSchema.safeParse({
        id: 'rounds',
        output_format,
        loop: {
          prompt: 'p',
          until_field: 'done',
          // Ends in a second command, which must not run after the field passed.
          until_bash: 'state=$CHECK; [ "$state" = passes ]',
          max_iterations: 2,
        },
      })
    );
    const node = dagNodeSchema.parse(printedNode(error.issues[0]?.message ?? '', []));
    if (node.kind !== 'loop_group') throw new Error('expected a loop');
    const check = node.loop_group.until_bash.replace('$step.output.done', '$DONE');
    const exits = async (DONE: string, CHECK: string): Promise<boolean> =>
      execFileAsync('bash', ['-c', check], { env: { ...process.env, DONE, CHECK } }).then(
        () => true,
        () => false
      );
    expect(
      await Promise.all([exits('true', 'fails'), exits('false', 'passes'), exits('false', 'fails')])
    ).toEqual([true, true, false]);
  });

  test.each(['prompt', 'command', 'until_field'])('%s beside nodes is refused by name', setting => {
    const error = validationError(
      dagNodeSchema.safeParse({
        id: 'rounds',
        loop: { [setting]: 'done', until_bash, max_iterations: 2, nodes: [body] },
      })
    );
    expect(error.issues.some(issue => issue.message.includes(`'loop.${setting}'`))).toBe(true);
  });

  test('a loop that is refused for a second reason names both', () => {
    const error = validationError(
      dagNodeSchema.safeParse({
        id: 'rounds',
        loop_group: { until: 'DONE', until_bash, max_iterations: 2, nodes: [body] },
      })
    );
    expect(error.issues).toHaveLength(2);
  });

  test('the record a finished single-prompt loop left still reads', () => {
    const stored = { id: 'rounds', kind: 'loop', command: 'go' };
    expect(nodeDescriptorSchema.parse(stored)).toEqual(stored as never);
  });
});

describe('LOOP_GROUP_NODE_AI_FIELDS', () => {
  test('excludes model/provider (forwarded to body AI nodes)', () => {
    expect(LOOP_GROUP_NODE_AI_FIELDS).not.toContain('model');
    expect(LOOP_GROUP_NODE_AI_FIELDS).not.toContain('provider');
  });
});

describe('dagNodeSchema — loop selects timeout', () => {
  // The mode transform drops every key the mode does not select, so a value that
  // never reaches the parsed node can never reach the until_bash subprocess.
  test('carries timeout through the loop transform', () => {
    const result = dagNodeSchema.parse({
      id: 'grp',
      timeout: 600_000,
      loop: { until_bash: 'true', max_iterations: 3, nodes: [{ id: 'x', prompt: 'x' }] },
    });
    expect(result).toMatchObject({ kind: 'loop_group', timeout: 600_000 });
  });

  test.each([0, -1, Number.POSITIVE_INFINITY])('rejects an invalid timeout of %s', timeout => {
    const mode = {
      loop: {
        until_bash: 'true',
        max_iterations: 3,
        nodes: [{ id: 'x', prompt: 'x' }],
      },
    };
    const error = validationError(dagNodeSchema.safeParse({ id: 'grp', timeout, ...mode }));
    expect(error.issues).toContainEqual(
      expect.objectContaining({
        path: ['timeout'],
      })
    );
    if (Number.isFinite(timeout)) {
      expect(error.issues).toContainEqual(
        expect.objectContaining({ message: "'timeout' must be a positive number (ms)" })
      );
    }
  });
});
