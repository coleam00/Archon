/**
 * The web builder's default loop node is engine-valid as it stands. The builder
 * validates through the server, but a default the engine rejects would greet
 * every author with an error, so the default is checked against the engine here.
 * This file imports both packages; nothing here ships in the web bundle.
 */
import { providerRegistry } from '@archon/providers';
import { describe, expect, test } from 'bun:test';
import { parseWorkflow } from '../packages/workflows/src/loader';
import {
  createEditorState,
  editorReducer,
} from '../packages/web/src/experiments/console/builder/editor/state';
import { toWorkflowDefinition } from '../packages/web/src/experiments/console/builder/model/to-workflow';
import { serializeToYaml } from '../packages/web/src/experiments/console/builder/yaml';

describe('new builder loops', () => {
  test('an untouched new loop exports a valid shell completion check without warnings', () => {
    const initial = createEditorState({
      name: 'new-loop',
      description: 'New loop defaults',
      meta: {},
      nodes: [],
    });
    const { workflow } = editorReducer(initial, {
      type: 'add-node',
      variant: 'loop',
      position: { x: 0, y: 0 },
      at: 0,
    });
    const exported = toWorkflowDefinition(workflow);
    const loop = exported.nodes[0]?.loop;
    if (!loop) throw new Error('New loop is missing its configuration');
    const check = loop.until_bash;
    if (!check?.trim()) throw new Error('New loop is missing its shell completion check');

    const parsed = parseWorkflow(serializeToYaml(exported), 'new-loop.yaml', providerRegistry);
    expect(parsed.error).toBeNull();
    expect(parsed.warnings).toEqual([]);
    const parsedNode = parsed.workflow?.nodes[0];
    if (!parsedNode || !('loop' in parsedNode)) throw new Error('Parsed loop is missing');
    expect(parsedNode.loop?.until_bash).toBe(check);

    // The default check must not report completion before the author writes one.
    expect(Bun.spawnSync(['bash', '-c', check]).exitCode).toBe(1);
  });
});
