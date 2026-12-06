import { describe, expect, it } from 'bun:test';
import { dagNodeSchema, type DagNode } from '../schemas';
import { resolveResumeLineage, type ResumeLineage } from './resume-lineage';

/** A node as authored YAML parses it; these fixtures never use `include:`. */
function parsed(raw: unknown): DagNode {
  const node = dagNodeSchema.parse(raw);
  if (node.kind === 'include') throw new Error('fixture nodes never include');
  return node;
}

function node(id: string, depends_on: string[] = [], resume?: string): DagNode {
  return parsed({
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

  it('keeps a parallel resumer on a longer path from continuing its sibling', () => {
    const nodes = [node('s'), node('a', ['s'], 's'), node('x', ['s']), node('b', ['x'], 's')];
    expect(resolve(nodes, 'b', 's').forkKey).toBe('s');
  });

  function group(id: string, depends_on: string[], body: unknown[]): DagNode {
    return parsed({
      id,
      depends_on,
      loop_group: { max_iterations: 2, until_bash: 'true', nodes: body },
    });
  }

  it("counts a completed loop group's owner as a resumer for the nodes after it", () => {
    const nodes = [
      node('source'),
      group(
        'corrections',
        ['source'],
        [{ id: 'owner', prompt: 'o', context: { resume: 'source' } }]
      ),
      node('report', ['corrections'], 'source'),
    ];
    expect(resolve(nodes, 'report', 'source').forkKey).toBe('corrections.owner');
    expect(resolve(nodes, 'report', 'source', ['corrections.owner']).forkKey).toBe('source');
  });

  it('continues the later of serial owners in one group', () => {
    const nodes = [
      node('s'),
      group(
        'g',
        ['s'],
        [
          { id: 'owner', prompt: 'o', context: { resume: 's' } },
          { id: 'second', prompt: 'p', context: { resume: 's' }, depends_on: ['owner'] },
        ]
      ),
      node('report', ['g'], 's'),
    ];
    expect(resolve(nodes, 'report', 's')).toEqual({
      forkKey: 'g.second',
      // Owners keep private cursors, so `second`'s final session is not a child of
      // `owner`'s: `second` resolved `owner`, and only its session is passed on.
      chain: ['g.second'],
      dropped: [],
    });
  });

  it('keeps a nested owner private to the enclosing body', () => {
    const nodes = [
      node('s'),
      node('fix', ['s'], 's'),
      group(
        'outer',
        ['fix'],
        [
          {
            id: 'inner',
            loop_group: {
              max_iterations: 2,
              until_bash: 'true',
              nodes: [{ id: 'owner', prompt: 'o', context: { resume: 's' } }],
            },
          },
        ]
      ),
      node('report', ['outer'], 's'),
    ];
    expect(resolve(nodes, 'report', 's').forkKey).toBe('fix');
  });

  it('passes on the owner that resolved parallel owners inside the group', () => {
    const nodes = [
      node('s'),
      group(
        'g',
        ['s'],
        [
          { id: 'a', prompt: 'a', context: { resume: 's' } },
          { id: 'b', prompt: 'b', context: { resume: 's' } },
          { id: 'join', prompt: 'j', context: { resume: 's' }, depends_on: ['a', 'b'] },
        ]
      ),
      node('report', ['g'], 's'),
    ];
    expect(resolve(nodes, 'report', 's')).toEqual({
      forkKey: 'g.join',
      chain: ['g.join'],
      dropped: [],
    });
    // Without its session the join resolved nothing: the owners stay diverged.
    expect(resolve(nodes, 'report', 's', ['g.join'])).toEqual({
      forkKey: 's',
      chain: [],
      dropped: ['g.a', 'g.b'],
    });
  });

  it('never infers ancestry between owners the body does not order', () => {
    const nodes = [
      node('s'),
      group(
        'g',
        ['s'],
        [
          { id: 'a', prompt: 'a', context: { resume: 's' } },
          { id: 'c', prompt: 'c', context: { resume: 's' }, depends_on: ['a'] },
          { id: 'b', prompt: 'b', context: { resume: 's' } },
        ]
      ),
      node('report', ['g'], 's'),
    ];
    expect(resolve(nodes, 'report', 's')).toEqual({
      forkKey: 's',
      chain: [],
      dropped: ['g.a', 'g.c', 'g.b'],
    });
  });

  it('starts a body from the lineage its group was reached with', () => {
    const body = [node('owner', [], 'source'), node('second', ['owner'], 'source')];
    const entry = {
      tips: [
        ['fix', 'a'],
        ['fix', 'b'],
      ],
    };
    expect(resolve(body, 'owner', 'source', [], entry)).toEqual({
      forkKey: 'fix',
      chain: ['fix'],
      dropped: ['a', 'b'],
    });
    expect(resolve(body, 'second', 'source', [], entry).forkKey).toBe('owner');
  });
});
