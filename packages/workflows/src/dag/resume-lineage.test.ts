import { describe, expect, it } from 'bun:test';
import type { DagNode } from '../schemas';
import { makeTestResolvedNode } from '../test-utils';
import {
  exportedSessionKey,
  isOnlyConsumer,
  resolveGroupExport,
  resolveResumeLineage,
  type ResumeLineage,
} from './resume-lineage';

function node(id: string, depends_on: string[] = [], resume?: string): DagNode {
  return makeTestResolvedNode({
    id,
    prompt: id,
    ...(depends_on.length > 0 ? { depends_on } : {}),
    ...(resume !== undefined ? { context: { resume } } : {}),
  });
}

/** Every node left a session unless named in `without`. */
function resolve(
  nodes: DagNode[],
  nodeId: string,
  sourceId: string,
  without: string[] = [],
  entry?: ResumeLineage
) {
  return resolveResumeLineage(nodes, nodeId, sourceId, key => !without.includes(key), entry);
}

describe('resolveResumeLineage', () => {
  const chain = [
    node('implement'),
    node('fix', ['implement'], 'implement'),
    node('report', ['fix'], 'implement'),
  ];

  it('continues the newest upstream resumer in a chain', () => {
    expect(resolve(chain, 'fix', 'implement')).toEqual({
      forkKey: 'implement',
      chain: [],
      dropped: [],
    });
    expect(resolve(chain, 'report', 'implement')).toEqual({
      forkKey: 'fix',
      chain: ['fix'],
      dropped: [],
    });
  });

  it('passes through a middle resumer that left no session', () => {
    expect(resolve(chain, 'report', 'implement', ['fix']).forkKey).toBe('implement');
  });

  it('passes through a node that does not resume the source', () => {
    const nodes = [
      node('implement'),
      node('fix', ['implement'], 'implement'),
      node('lint', ['fix']),
      node('report', ['lint'], 'implement'),
    ];
    expect(resolve(nodes, 'report', 'implement').forkKey).toBe('fix');
  });

  it('keeps parallel resumers on separate branches of the source', () => {
    const nodes = [
      node('source'),
      node('a', ['source'], 'source'),
      node('b', ['source'], 'source'),
    ];
    expect(resolve(nodes, 'a', 'source').forkKey).toBe('source');
    expect(resolve(nodes, 'b', 'source').forkKey).toBe('source');
  });

  it('forks the last shared point of diverged resumers and names the dropped branches', () => {
    const nodes = [
      node('scope'),
      node('lens-a', ['scope'], 'scope'),
      node('lens-b', ['scope'], 'scope'),
      node('synthesize', ['lens-a', 'lens-b'], 'scope'),
      node('after', ['synthesize'], 'scope'),
    ];
    expect(resolve(nodes, 'synthesize', 'scope')).toEqual({
      forkKey: 'scope',
      chain: [],
      dropped: ['lens-a', 'lens-b'],
    });
    // The join resolved the branches: later nodes continue it and drop nothing more.
    expect(resolve(nodes, 'after', 'scope')).toEqual({
      forkKey: 'synthesize',
      chain: ['synthesize'],
      dropped: [],
    });
  });

  it('meets diverged resumers at a shared middle resumer', () => {
    const nodes = [
      node('s'),
      node('m', ['s'], 's'),
      node('a', ['m'], 's'),
      node('b', ['m'], 's'),
      node('join', ['a', 'b'], 's'),
    ];
    expect(resolve(nodes, 'join', 's')).toEqual({
      forkKey: 'm',
      chain: ['m'],
      dropped: ['a', 'b'],
    });
  });

  it('absorbs a branch that only reaches an older point of the same chain', () => {
    const nodes = [
      node('s'),
      node('fix', ['s'], 's'),
      node('lint', ['s']),
      node('report', ['fix', 'lint'], 's'),
    ];
    expect(resolve(nodes, 'report', 's')).toEqual({ forkKey: 'fix', chain: ['fix'], dropped: [] });
  });

  it('keys lineage per source', () => {
    const nodes = [
      node('writer1'),
      node('reviewer1', ['writer1']),
      node('writer2', ['reviewer1'], 'writer1'),
      node('reviewer2', ['writer2'], 'reviewer1'),
      node('writer3', ['reviewer2'], 'writer2'),
    ];
    expect(resolve(nodes, 'writer2', 'writer1').forkKey).toBe('writer1');
    expect(resolve(nodes, 'reviewer2', 'reviewer1').forkKey).toBe('reviewer1');
    expect(resolve(nodes, 'writer3', 'writer2').forkKey).toBe('writer2');
  });

  it('keeps diverged branches unresolved through a join that does not resume the source', () => {
    const nodes = [
      node('s'),
      node('a', ['s'], 's'),
      node('b', ['s'], 's'),
      node('check', ['a', 'b']),
      node('report', ['check', 'a'], 's'),
    ];
    // A redundant edge to one branch must not pick that branch.
    expect(resolve(nodes, 'report', 's')).toEqual({
      forkKey: 's',
      chain: [],
      dropped: ['a', 'b'],
    });
  });

  it('keeps a join after a later node also depends on a branch the join resolved', () => {
    const nodes = [
      node('s'),
      node('a', ['s'], 's'),
      node('b', ['s'], 's'),
      node('join', ['a', 'b'], 's'),
      node('report', ['join', 'a'], 's'),
    ];
    // The extra edge to `a` changes nothing: `join` already resolved it.
    expect(resolve(nodes, 'report', 's')).toEqual({
      forkKey: 'join',
      chain: ['join'],
      dropped: [],
    });
  });

  it('keeps a join when a later node depends on any step of a branch it resolved', () => {
    const nodes = [
      node('s'),
      node('a1', ['s'], 's'),
      node('a2', ['a1'], 's'),
      node('b', ['s'], 's'),
      node('join', ['a2', 'b'], 's'),
      node('after-step', ['join', 'a1'], 's'),
      node('after-tip', ['join', 'a2'], 's'),
      node('x', ['a1'], 's'),
      node('independent', ['join', 'x'], 's'),
    ];
    for (const id of ['after-step', 'after-tip']) {
      expect(resolve(nodes, id, 's')).toEqual({ forkKey: 'join', chain: ['join'], dropped: [] });
    }
    // `x` continued `a1` without the join, so its turns are not resolved: the two diverge.
    expect(resolve(nodes, 'independent', 's')).toEqual({
      forkKey: 's',
      chain: [],
      dropped: ['join', 'x'],
    });
  });

  it('keeps a parallel resumer on a longer path from continuing its sibling', () => {
    const nodes = [node('s'), node('a', ['s'], 's'), node('x', ['s']), node('b', ['x'], 's')];
    expect(resolve(nodes, 'b', 's').forkKey).toBe('s');
  });

  function group(id: string, depends_on: string[], body: unknown[]): DagNode {
    return makeTestResolvedNode({
      id,
      depends_on,
      loop: { max_iterations: 2, until_bash: 'true', nodes: body },
    });
  }

  it("continues a completed group's export for the source, and passes through without one", () => {
    const nodes = [
      node('source'),
      node('fix', ['source'], 'source'),
      group(
        'outer',
        ['fix'],
        [
          {
            id: 'inner',
            loop: {
              max_iterations: 2,
              until_bash: 'true',
              nodes: [{ id: 'owner', prompt: 'o', context: { resume: 'source' } }],
            },
          },
        ]
      ),
      node('report', ['outer'], 'source'),
    ];
    const exportKey = exportedSessionKey('outer', 'source');
    // A nested owner reaches the nodes after its groups through the outer group's export.
    expect(resolve(nodes, 'report', 'source')).toEqual({
      forkKey: exportKey,
      chain: ['fix', exportKey],
      dropped: [],
    });
    expect(resolve(nodes, 'report', 'source', [exportKey]).forkKey).toBe('fix');
  });

  it('starts a body from the lineage its group was reached with', () => {
    const body = [node('owner', [], 'source'), node('second', ['owner'], 'source')];
    const entry = {
      tips: [
        ['fix', 'a'],
        ['fix', 'b'],
      ],
      resolved: [],
    };
    expect(resolve(body, 'owner', 'source', [], entry)).toEqual({
      forkKey: 'fix',
      chain: ['fix'],
      dropped: ['a', 'b'],
    });
    expect(resolve(body, 'second', 'source', [], entry).forkKey).toBe('owner');
  });
});

describe('isOnlyConsumer', () => {
  const group = (id: string, depends_on: string[], resume: string): DagNode =>
    makeTestResolvedNode({
      id,
      depends_on,
      loop: {
        max_iterations: 2,
        until_bash: 'true',
        nodes: [{ id: `${id}-owner`, prompt: 'owner', context: { resume } }],
      },
    });
  const loop = makeTestResolvedNode({
    id: 'implement',
    loop: { until_bash: 'true', max_iterations: 2, nodes: [{ id: 'work', prompt: 'work' }] },
  });
  const agent = (id: string, depends_on: string[], fields: object): DagNode =>
    makeTestResolvedNode({ id, prompt: id, depends_on, ...fields });

  /** One layer per entry; the lineage is resolved with every node having left a session. */
  const ask = (
    layers: DagNode[][],
    nodeId: string,
    sourceId: string,
    persistSessions = false
  ): boolean =>
    isOnlyConsumer(
      layers,
      nodeId,
      sourceId,
      resolve(layers.flat(), nodeId, sourceId),
      persistSessions
    );

  const implement = node('implement');
  const fix = node('fix', ['implement'], 'implement');
  const report = node('report', ['fix'], 'implement');

  it('holds for nodes that take turns on one session', () => {
    expect(ask([[implement], [fix], [report]], 'fix', 'implement')).toBe(true);
    expect(ask([[implement], [fix], [report]], 'report', 'implement')).toBe(true);
    const named = [[implement], [fix], [node('report', ['fix'], 'fix')]];
    expect(ask(named, 'fix', 'implement')).toBe(true);
    expect(ask(named, 'report', 'fix')).toBe(true);
    const reviewed = [
      [implement],
      [agent('review', ['implement'], { context: 'fresh' })],
      [node('fix', ['review'], 'implement')],
    ];
    expect(ask(reviewed, 'fix', 'implement')).toBe(true);
  });

  const other = node('other', ['implement'], 'implement');
  const asFix = (layers: DagNode[][]) => ({ layers, nodeId: 'fix' });
  it.each([
    ['a parallel resumer', asFix([[implement], [fix, other]])],
    [
      'a join of parallel branches',
      {
        layers: [[implement], [fix, other], [node('join', ['fix', 'other'], 'implement')]],
        nodeId: 'join',
      },
    ],
    [
      'another node naming the same starting point',
      { layers: [[implement], [fix], [report, node('other', ['fix'], 'fix')]], nodeId: 'report' },
    ],
    [
      'an earlier node naming the starting point itself',
      {
        layers: [
          [implement],
          [fix],
          [node('check', ['fix'], 'fix')],
          [node('report', ['check'], 'implement')],
        ],
        nodeId: 'report',
      },
    ],
    [
      'a loop resuming the source beside the node',
      asFix([[implement], [fix, group('rounds', ['implement'], 'implement')]]),
    ],
    [
      'a default-context node in between',
      asFix([[implement], [node('lint', ['implement'])], [node('fix', ['lint'], 'implement')]]),
    ],
    ['a source with context: same', asFix([[agent('implement', [], { context: 'same' })], [fix]])],
    [
      'a source with persist_session',
      asFix([[agent('implement', [], { persist_session: true })], [fix]]),
    ],
    ['a loop source', asFix([[loop], [fix]])],
    [
      "a loop's export",
      asFix([
        [implement],
        [group('rounds', ['implement'], 'implement')],
        [node('fix', ['rounds'], 'implement')],
      ]),
    ],
  ])('fails for %s', (_case, { layers, nodeId }) => {
    expect(ask(layers, nodeId, 'implement')).toBe(false);
  });

  it('fails in a workflow that persists sessions', () => {
    expect(ask([[implement], [fix]], 'fix', 'implement', true)).toBe(false);
  });
});

describe('resolveGroupExport', () => {
  const cursor = (sessionId: string, lineage: string[] = [], resolves?: string[]) => ({
    sessionId,
    provider: 'claude',
    ...(lineage.length > 0
      ? { lineage: lineage.map(id => ({ key: id, sessionId: id, provider: 'claude' })) }
      : {}),
    ...(resolves !== undefined ? { resolves } : {}),
  });
  const entry = cursor('fix', ['s']);

  it('passes on a single owner', () => {
    const result = resolveGroupExport(
      [{ key: 'o', cursor: cursor('o2', ['s', 'fix', 'o1']) }],
      entry
    );
    expect(result).toEqual({ exported: cursor('o2', ['s', 'fix', 'o1']), dropped: [] });
  });

  it('passes on the session two owners both forked, and drops both', () => {
    const result = resolveGroupExport(
      [
        { key: 'a', cursor: cursor('a1', ['s', 'fix']) },
        { key: 'b', cursor: cursor('b1', ['s', 'fix', 'a1']) },
        { key: 'c', cursor: cursor('c1', ['s', 'fix', 'a1']) },
      ],
      entry
    );
    expect(result.exported?.sessionId).toBe('a1');
    expect(result.exported?.lineage?.map(e => e.sessionId)).toEqual(['s', 'fix']);
    expect(result.dropped).toEqual(['b', 'c']);
  });

  it('exports nothing when owners share only the entry', () => {
    const result = resolveGroupExport(
      [
        { key: 'a', cursor: cursor('a2', ['s', 'fix', 'a1']) },
        { key: 'b', cursor: cursor('b1', ['s', 'fix']) },
      ],
      entry
    );
    expect(result).toEqual({ dropped: ['a', 'b'] });
  });

  it('absorbs an owner whose session another owner continued', () => {
    const result = resolveGroupExport(
      [
        { key: 'a', cursor: cursor('a1', ['s', 'fix']) },
        { key: 'b', cursor: cursor('b1', ['s', 'fix', 'a1']) },
      ],
      entry
    );
    expect(result).toEqual({ exported: cursor('b1', ['s', 'fix', 'a1']), dropped: [] });
  });

  it('absorbs branches a joining owner gave up', () => {
    const result = resolveGroupExport(
      [
        { key: 'a', cursor: cursor('a1', ['s', 'fix']) },
        { key: 'b', cursor: cursor('b1', ['s', 'fix']) },
        { key: 'join', cursor: cursor('j1', ['s', 'fix'], ['a1', 'b1']) },
      ],
      entry
    );
    expect(result.exported?.sessionId).toBe('j1');
    expect(result.dropped).toEqual([]);
  });

  it('treats a cursor without lineage (older metadata) as a chain of itself', () => {
    const result = resolveGroupExport(
      [
        { key: 'a', cursor: cursor('a1') },
        { key: 'b', cursor: cursor('b1', ['s', 'fix']) },
      ],
      entry
    );
    expect(result).toEqual({ dropped: ['a', 'b'] });
  });

  it("takes a nested group's export as a tip", () => {
    const nested = exportedSessionKey('inner', 's');
    const result = resolveGroupExport([{ key: nested, cursor: cursor('i1', ['s', 'fix']) }], entry);
    expect(result.exported?.sessionId).toBe('i1');
  });
});
