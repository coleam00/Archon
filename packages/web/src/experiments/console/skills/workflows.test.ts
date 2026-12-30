import { describe, test, expect, afterEach } from 'bun:test';
import { getWorkflowGraph, listWorkflows } from './workflows';

describe('listWorkflows — declared inputs survive the wire mapping (#2554)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("carries a workflow's declared inputs through to the console primitive", async () => {
    globalThis.fetch = ((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            workflows: [
              {
                workflow: {
                  name: 'review-block',
                  description: 'reviews a diff',
                  inputs: { diff: { required: true }, style: { default: 'strict' } },
                },
                source: 'project',
              },
            ],
            recommended: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )) as typeof fetch;

    const result = await listWorkflows('/repo');

    expect(result.workflows[0].inputs).toEqual([
      { name: 'diff', required: true, default: null, description: null, fromMessage: false },
      { name: 'style', required: false, default: 'strict', description: null, fromMessage: false },
    ]);
  });
});

describe('getWorkflowGraph', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('draws each node under the kind the server serves, reading the given project', async () => {
    // The list route sends normalized engine nodes with their closed kind under `kind`.
    const requested: string[] = [];
    globalThis.fetch = ((input: RequestInfo | URL, _init?: RequestInit) => {
      requested.push(String(input));
      return Promise.resolve(
        new Response(
          JSON.stringify({
            workflows: [
              {
                workflow: {
                  name: 'deliver',
                  description: 'delivers',
                  nodes: [
                    { id: 'sh', kind: 'bash', script: 'true', runtime: 'sh' },
                    { id: 'child', kind: 'workflow', workflow: 'other', depends_on: ['sh'] },
                    { id: 'rounds', kind: 'loop_group', depends_on: ['child'] },
                    { id: 'fan', kind: 'compose_fan_out', include: 'body', depends_on: ['sh'] },
                  ],
                },
                source: 'project',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    }) as typeof fetch;

    await expect(getWorkflowGraph('deliver', '/repo')).resolves.toEqual([
      { id: 'sh', dependsOn: [], kind: 'bash' },
      { id: 'child', dependsOn: ['sh'], kind: 'workflow' },
      { id: 'rounds', dependsOn: ['child'], kind: 'loop_group' },
      { id: 'fan', dependsOn: ['sh'], kind: 'compose_fan_out' },
    ]);
    expect(requested).toEqual(['/api/workflows?cwd=%2Frepo']);
  });
});
