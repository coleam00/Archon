/**
 * The console names a node kind with a copy of the engine's rule, because `@archon/web` cannot
 * import `@archon/workflows`. Both must give every kind the same word, a kind added later included.
 */
import { expect, test } from 'bun:test';
import { WORKFLOW_NODE_TYPES } from '../packages/paths/src/telemetry-events';
import { kindWord } from '../packages/web/src/experiments/console/components/graph-status';
import { authoredNodeWord } from '../packages/workflows/src/node-type-name';

test('the console and the engine name every node kind alike', () => {
  expect(WORKFLOW_NODE_TYPES.map(kindWord)).toEqual(WORKFLOW_NODE_TYPES.map(authoredNodeWord));
});
