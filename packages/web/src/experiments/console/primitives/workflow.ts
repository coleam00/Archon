import type { components } from '@/lib/api.generated';

/**
 * Where a workflow lives — engine-known (`project` / `global` / `bundled`).
 * Derived from the generated OpenAPI schema (`@/lib/api.generated`) so the
 * union cannot silently drift between this primitive and the server. #2578
 * closed a hand-maintained mirror here that collapsed unrecognised values to
 * `'bundled'`; the precedent is the same fix PR #2570 made for `CommandGroup`
 * (`packages/web/src/lib/command-groups.ts`). The console's lint guard
 * disallows named imports from `@/lib/api`, so the type is sourced from the
 * generated file directly (the `packages/web/src/lib/api.ts` re-export
 * carries the same bytes either way).
 */
export type WorkflowSource = components['schemas']['WorkflowSource'];

/**
 * One entry of a workflow's declared `inputs:` signature (#2470), flattened for
 * rendering. A run supplies values for these; an omitted name takes `default`, and a
 * `required` one with no value is refused before the run starts (#2554).
 */
type WorkflowInputSpec = NonNullable<
  components['schemas']['WorkflowListDefinition']['inputs']
>[string];

export interface WorkflowInput {
  name: string;
  required: NonNullable<WorkflowInputSpec['required']>;
  default: string | null;
  description: NonNullable<WorkflowInputSpec['description']> | null;
  /** The run's message fills this input (`from: message`), so a form asks for it there. */
  fromMessage: boolean;
}

export interface Workflow {
  name: components['schemas']['WorkflowListDefinition']['name'];
  description: components['schemas']['WorkflowListDefinition']['description'] | null;
  /**
   * Where the workflow came from. Known values carry `WorkflowSource` literals;
   * the `(string & {})` widening surfaces an unrecognised value verbatim rather
   * than collapsing it to `'bundled'`, which would misreport where it lives
   * (#2578). The `& {}` keeps the known literals visible in autocomplete.
   */
  source: WorkflowSource | (string & {});
  /**
   * Keys this workflow's YAML declares that the engine silently drops (#2213).
   * Empty for a clean workflow. The workflow still loads and runs — this is what
   * was ignored, which can include a gate the author believed they had.
   */
  parseWarnings: NonNullable<components['schemas']['WorkflowListEntry']['parseWarnings']>;
  /** Runs only when another workflow includes it, so the start form does not offer it. */
  includeOnly: components['schemas']['WorkflowListEntry']['includeOnly'];
  /** Declared `inputs:` in declaration order; empty when the workflow declares none. */
  inputs: WorkflowInput[];
}

type RawWorkflowShape = Pick<components['schemas']['WorkflowListDefinition'], 'name'> &
  Partial<
    Pick<components['schemas']['WorkflowListDefinition'], 'description' | 'inputs' | 'returns'>
  >;
type RawWorkflowEntry = Pick<components['schemas']['WorkflowListEntry'], 'parseWarnings'> &
  Partial<Pick<components['schemas']['WorkflowListEntry'], 'includeOnly'>> & {
    workflow: RawWorkflowShape;
    source: Workflow['source'];
  };

export function toWorkflow(raw: RawWorkflowEntry): Workflow {
  // Pass the raw source through verbatim. Three distinct sources matter for
  // sort + badge — project (repo-local) > global (home-scoped
  // `~/.archon/workflows`) > bundled (defaults shipped with Archon) — but
  // an unrecognised value must not be collapsed to `'bundled'` (that would
  // misreport where it lives, #2578). Mirrors
  // `groupCommandsBySource` in `@/lib/command-groups.ts` (#2570): surface
  // unknown values rather than hide them.
  const src: WorkflowSource | (string & {}) = raw.source;
  // Object key order preserves the YAML's declaration order for string keys, so the
  // run form renders inputs in the order the author wrote them.
  const inputs: WorkflowInput[] = Object.entries(raw.workflow.inputs ?? {}).map(([name, spec]) => ({
    name,
    required: spec?.required === true,
    default:
      spec?.default == null
        ? null
        : typeof spec.default === 'string'
          ? spec.default
          : (JSON.stringify(spec.default) ?? null),
    description: spec?.description ?? null,
    fromMessage: spec?.from === 'message',
  }));
  return {
    name: raw.workflow.name,
    description: raw.workflow.description ?? null,
    source: src,
    parseWarnings: raw.parseWarnings ?? [],
    includeOnly: raw.includeOnly === true,
    inputs,
  };
}

/**
 * The workflows a start can run, the repo-curated recommended names among them (declared order),
 * those a start cannot run, and the version of the project's files the list is of.
 */
export interface WorkflowListResult
  extends Pick<
    components['schemas']['WorkflowListResponse'],
    'recommended' | 'notStartable' | 'definitions'
  > {
  workflows: Workflow[];
}
