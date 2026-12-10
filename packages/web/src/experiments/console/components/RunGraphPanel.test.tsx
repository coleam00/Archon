import { afterEach, expect, test } from 'bun:test';
import { invalidate, set } from '../store/cache';
import type { WorkflowGraphNode, WorkflowNodeKind } from '../primitives/workflow-graph';
import { installDom } from '../factory/test-dom.test-helpers';

const { mount } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { RunGraphPanel } = await import('./RunGraphPanel');

/** The glyph each kind draws. The first eight are the console's from before kinds were served. */
const GLYPHS: Record<WorkflowNodeKind, string> = {
  prompt: '·',
  command: '/',
  bash: '$',
  script: '⧉',
  approval: '◈',
  wait: '◷',
  loop: '↻',
  cancel: '⊘',
  workflow: '↳',
  loop_group: '⟲',
  compose_fan_out: '⋔',
};

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  invalidate('workflow-graph:');
});

test("the run graph draws each node under the kind the server served, with that kind's glyph", async () => {
  const kinds = Object.keys(GLYPHS) as WorkflowNodeKind[];
  const graph: WorkflowGraphNode[] = kinds.map(kind => ({ id: `n-${kind}`, dependsOn: [], kind }));
  set('workflow-graph:deliver:/repo', graph);

  const mounted = await mount(
    <RunGraphPanel
      workflowName="deliver"
      projectCwd="/repo"
      nodes={[]}
      live={false}
      selectedNodeId={null}
    />
  );
  unmount = mounted.unmount;

  const drawn = [...mounted.container.querySelectorAll('[data-step]')].map(button => ({
    id: button.getAttribute('data-step'),
    title: button.getAttribute('title'),
    glyph: button.querySelector('span')?.textContent,
  }));
  expect(drawn).toEqual(
    kinds.map(kind => ({
      id: `n-${kind}`,
      title: `n-${kind} · ${kind} · pending`,
      glyph: GLYPHS[kind],
    }))
  );
  // No two kinds share a glyph.
  expect(new Set(Object.values(GLYPHS)).size).toBe(kinds.length);
});
