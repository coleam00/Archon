/**
 * Lints the bundled workflows against engine and provider rules. It lives in `scripts/`
 * because it reads the bundled pack and the engine's loader together; engine
 * tests never read the pack.
 */
import { describe, expect, it } from 'bun:test';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { collectStrictSchemaViolations } from '../packages/workflows/src/dag/capability-preflight';
import { parseWorkflow } from '../packages/workflows/src/loader';
import { runStart } from '../packages/workflows/src/test-utils';
import { discoverWorkflows } from '../packages/workflows/src/workflow-discovery';
import {
  type AuthoredNode,
  type DagNode,
  type ResolvedWorkflow,
  type WorkflowDefinition,
  type WorkflowModelRef,
  isIncludeDirective,
  isLoopGroupNode,
} from '../packages/workflows/src/schemas';

registerBuiltinProviders();

/**
 * The bundled workflows as a run loads them: a pack's settings and named schemas are only
 * known to discovery, so parsing the bundled text alone would refuse a workflow that uses them.
 */
const discovered = await discoverWorkflows(null, {});
const bundled = discovered.workflows
  .filter(({ source }) => source === 'bundled')
  .map(({ workflow }) => workflow);

/**
 * The nodes a workflow file declares itself. An `include:` is left out: it has no schema of
 * its own, and the file it names is linted too.
 */
function declaredNodes(nodes: readonly AuthoredNode[]): DagNode[] {
  return nodes.flatMap((node): DagNode[] => {
    if (isIncludeDirective(node)) return [];
    if (!isLoopGroupNode(node)) return [node];
    const body = declaredNodes(node.loop_group.nodes);
    return [{ ...node, loop_group: { ...node.loop_group, nodes: body } }];
  });
}

function parsed(source: string): WorkflowDefinition {
  const result = parseWorkflow(source, 'fixture.yaml');
  if (result.workflow === null) throw new Error(result.error.error);
  return result.workflow;
}

function strictSchemaViolations(
  workflow: Pick<WorkflowDefinition | ResolvedWorkflow, 'name' | 'provider'> & {
    nodes: readonly AuthoredNode[];
  }
): string[] {
  return collectStrictSchemaViolations(
    providerRegistry,
    declaredNodes(workflow.nodes),
    runStart(workflow.provider ?? 'codex')
  ).map(issue => {
    const location = `${workflow.name}:${issue.nodeId} ${issue.schemaPath}`;
    switch (issue.kind) {
      case 'unsupported-conversion':
        return `${location} ${issue.message}`;
      case 'missing-properties':
        return `${location} missing properties`;
      case 'missing-required':
        return `${location} missing required keys ${issue.missing.join(', ')}`;
    }
  });
}

describe('bundled workflows', () => {
  it('every bundled workflow loads', () => {
    expect(discovered.errors).toEqual([]);
    expect(bundled.length).toBeGreaterThan(0);
  });

  // OpenAI Structured Outputs (the Codex provider's path) accepts only an object at a
  // schema's root, so a root union or scalar ends the node on every call there. A
  // decision with variants nests its union under a property instead.
  it('every bundled output_format has a plain object at its root', () => {
    const offenders: string[] = [];
    const visit = (workflow: string, nodes: readonly unknown[]): void => {
      for (const node of nodes as Record<string, unknown>[]) {
        const format = node.output_format as Record<string, unknown> | undefined;
        if (
          format !== undefined &&
          (format.type !== 'object' || 'anyOf' in format || 'oneOf' in format || 'allOf' in format)
        ) {
          offenders.push(`${workflow}:${String(node.id)}`);
        }
        const group = node.loop_group as { nodes?: unknown[] } | undefined;
        if (group?.nodes) visit(workflow, group.nodes);
      }
    };
    for (const workflow of bundled) visit(workflow.name, workflow.nodes);
    expect(offenders).toEqual([]);
  });

  it.each([
    [
      'Codex group under Claude',
      'claude',
      'codex',
      ['fixture:inner output_format missing required keys note'],
    ],
    ['Claude group under Codex', 'codex', 'claude', []],
    [
      'Codex install default',
      undefined,
      undefined,
      ['fixture:inner output_format missing required keys note'],
    ],
  ])('%s', (_name, workflowProvider, groupProvider, expected) => {
    const source = `
name: fixture
description: Strict schema provider inheritance
${workflowProvider === undefined ? '' : `provider: ${workflowProvider}`}
nodes:
  - id: group
    ${groupProvider === undefined ? '' : `provider: ${groupProvider}`}
    loop_group:
      max_iterations: 1
      until_bash: "true"
      nodes:
        - id: inner
          prompt: Produce a result
          output_format:
            type: object
            properties:
              note: { type: string }
            required: []
`;
    expect(strictSchemaViolations(parsed(source))).toEqual(expected);
  });

  it('preserves unsupported-conversion diagnostics', () => {
    const source = `
name: fixture
description: Unsupported strict schema
nodes:
  - id: result
    prompt: Produce a result
    output_format:
      type: object
      properties:
        note: { type: string }
      required: [note]
      allOf: [{}]
`;
    const violations = strictSchemaViolations(parsed(source));
    expect(violations).toEqual([
      expect.stringContaining(
        'fixture:result output_format Codex output schema at output_format.allOf cannot be converted safely'
      ),
    ]);
    expect(violations[0]).toContain('Use complete inline');
  });

  // Replaces the deleted scripts/output-format-strict.test.ts, which guarded this
  // same bundled set with a prose exemption rule for pinned providers. The engine now
  // owns the rule (launch preflight + `archon validate workflows`), and this test is
  // the CI backstop proving the shipped set stays clean. Scan under a Codex default
  // profile: an unpinned node routes to the install's default assistant, so an install
  // pinned to Codex is the reachable strict case. A node explicitly pinned to a
  // non-enforcing provider (Claude) is the documented opt-out and is skipped.
  it('every bundled workflow is compatible with Codex strict-mode schemas', () => {
    expect(bundled.flatMap(workflow => strictSchemaViolations(workflow))).toEqual([]);
  });
});

// Every bundled AI node must resolve a tier. A node that resolves none
// falls through to the install's default assistant — so a run pinned to one
// provider silently executes that node on another and spends its quota. Which
// tier a node names is an ordinary authoring choice and changes freely; that it
// resolves one at all is the invariant this protects.
//
// Node types are derived from the workflow definition rather than restated: a hand-written
// copy of the node union would drift the moment a node kind is added.
type PackNode = WorkflowDefinition['nodes'][number];
type LoopGroupBodyNode = Extract<PackNode, { kind: 'loop_group' }>['loop_group']['nodes'][number];

describe('bundled tier coverage', () => {
  it('resolves a tier for every AI node', () => {
    const uncovered: string[] = [];

    for (const workflow of bundled) {
      // Walk with the scope a node actually resolves against, mirroring the resolver:
      //  - a node's own `model:` always wins;
      //  - an inherited model reaches a node only when the node resolves to the scope's
      //    own provider (include-expander's `workflowModelTravelsTo`), so a node naming
      //    a different provider inherits nothing;
      //  - a `loop_group` becomes the scope for its body, carrying whichever model it
      //    resolved, because the executor forwards its provider, model, tier and preset
      //    into the per-iteration context.
      interface Scope {
        provider: string | undefined;
        model: WorkflowModelRef | undefined;
      }

      const visit = (
        nodes: readonly (PackNode | LoopGroupBodyNode)[],
        trail: string,
        scope: Scope
      ): void => {
        for (const node of nodes) {
          const id = `${trail}${node.id}`;
          const ownProvider = 'provider' in node ? node.provider : undefined;
          const ownModel = 'model' in node ? node.model : undefined;
          const provider = ownProvider ?? scope.provider;
          const model = ownModel ?? (provider === scope.provider ? scope.model : undefined);

          // `agent` and `loop` both invoke a provider. `loop_group` runs none itself.
          if ((node.kind === 'agent' || node.kind === 'loop') && model === undefined) {
            uncovered.push(`${workflow.name}:${id}`);
          }
          if (node.kind === 'loop_group') {
            visit(node.loop_group.nodes, `${id}/`, { provider, model });
          }
        }
      };
      visit(workflow.nodes, '', { provider: workflow.provider, model: workflow.model });
    }

    expect(uncovered).toEqual([]);
  });
});
