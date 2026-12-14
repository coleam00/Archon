// @archon-test-isolated
/**
 * `@archon/paths` sits below `@archon/workflows` and cannot import its types, so it
 * mirrors the telemetry vocabularies this package owns. Workflow sources and node
 * type names are owned in `@archon/paths` instead. These checks make either kind of
 * vocabulary disagreement a compile or test failure the moment they drift, instead
 * of a silent wrong enum.
 */
import { describe, expect, test } from 'bun:test';
import type {
  WorkflowCancelReason,
  WorkflowErrorClass,
  WorkflowExitReason,
  WorkflowTelemetrySource,
} from '@archon/paths';
import { WORKFLOW_NODE_TYPES } from '@archon/paths/telemetry-events';
import { nodeFailureKindSchema, type NodeDescriptor } from './schemas/node-execution';
import { runCancelReasonSchema, runExitReasonSchema } from './schemas/run-terminal-reason';
import type { WorkflowSource } from './schemas/workflow';
import { nodeTypeName } from './node-type-name';
import { dryRunTraceEntrySchema } from './dry-run/schemas';

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const workflowSourcesMatch: Same<WorkflowSource, WorkflowTelemetrySource> = true;
const failureKindsMirrored: Same<
  (typeof nodeFailureKindSchema.options)[number],
  WorkflowErrorClass
> = true;
const exitReasonsMirrored: Same<(typeof runExitReasonSchema.options)[number], WorkflowExitReason> =
  true;
const cancelReasonsMirrored: Same<
  (typeof runCancelReasonSchema.options)[number],
  WorkflowCancelReason
> = true;

describe('telemetry vocabulary conformance with @archon/paths', () => {
  test('workflow schema and telemetry accept the same sources', () => {
    expect(workflowSourcesMatch).toBe(true);
  });

  test('failure kinds, exit reasons and cancel reasons are the same sets', () => {
    expect([failureKindsMirrored, exitReasonsMirrored, cancelReasonsMirrored]).toEqual([
      true,
      true,
      true,
    ]);
  });

  test('every node type name is produced by some node kind', () => {
    // One descriptor per discriminator combination the mapping switches on.
    const descriptors: NodeDescriptor[] = [
      { id: 'a', kind: 'agent', source: { kind: 'inline' } },
      { id: 'b', kind: 'agent', source: { kind: 'command', name: 'c' } },
      { id: 'c', kind: 'exec', runtime: 'sh' },
      { id: 'd', kind: 'exec', runtime: 'bun' },
      { id: 'e', kind: 'loop' },
      { id: 'f', kind: 'loop_group' },
      { id: 'g', kind: 'gate' },
      { id: 'h', kind: 'wait' },
      { id: 'i', kind: 'halt' },
      { id: 'j', kind: 'workflow' },
      { id: 'k', kind: 'compose_fan_out' },
      { id: 'l', kind: 'compose_fan_out_instance' },
    ];
    const produced = new Set(descriptors.map(nodeTypeName));
    // `nodeTypeName`'s `never` default already refuses an unnamed kind at compile
    // time; this covers the other direction: no name in the list is unreachable.
    expect([...produced].sort()).toEqual([...WORKFLOW_NODE_TYPES].sort());
  });

  test('the dry-run trace accepts exactly the node type names', () => {
    for (const entry of dryRunTraceEntrySchema.options) {
      expect(entry.shape.nodeType.options).toEqual([...WORKFLOW_NODE_TYPES]);
    }
  });
});
