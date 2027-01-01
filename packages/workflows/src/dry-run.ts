/** Workflow DAG simulation with caller-supplied outputs and opt-in trusted code execution. */
import { authoredNodeWord } from './node-type-name';
import { formatSkipCause } from './skip-cause';
import { createLogger, getArchonTempPath, getRunArtifactsDirForRoot } from '@archon/paths';
import { isRecord } from '@archon/paths/record';
import { validateNodeOutput } from './structured-output';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readComposedBindings } from './compiled-command';
import { declaredOutcome, outcomeFromValue } from './completed-outcome';
import { parseWholeExecutionCheckoutRef, type JsonValue } from './output-ref';
import { resolveWorkflowModelScope, assistantModelDefaults } from './node-model-resolution';
import type { ResolvedAiProfile } from './model-validation';
import type { WorkflowConfig } from './deps';
import {
  DEFAULT_WORKFLOW_SOURCE_CONFIG,
  liveSourceRoots,
  workflowSourceConfigFrom,
  type WorkflowSourceRoots,
} from './workflow-source';
import { resolveRunStartInputs, type PackSettingsSource, type SettingFiles } from './pack-settings';
import { inputDeclaration } from './workflow-inputs';
import { unsuppliedItemInputs } from './run-result';
import { runRepositorySource } from './run-forge-access';
import { readHead } from './checkout-observation';
import { runWithRunScope } from './workflow-variables';
import {
  isExecNode,
  isAgentNode,
  isLoopGroupNode,
  outputContractNode,
  type DagNode,
  type NodeOutput,
  type ResolvedWorkflow,
  type RunCompletedOutcome,
} from './schemas';
import {
  DRY_RUN_ID,
  firstOperationalFailure,
  type DryRunContext,
  type OutcomeList,
} from './dry-run/context';
import {
  dryRunResultSchema,
  type DryRunResult,
  type DryRunResolution,
  type DryRunTraceEntry,
} from './dry-run/schemas';
import {
  assertDisjointStubs,
  dryRunIterationStubsSchema,
  type DryRunIterationStubs,
  type DryRunStubs,
} from './dry-run/stubs';
import { formatDryRunFire } from './dry-run/fires';
import { dryRunStore, type DryRunState } from './dry-run/store';
import { simulateNodes } from './dry-run/simulate';
import { shownDryRunResult } from './dry-run/shown-result';
import { runWithSecrets } from '@archon/paths/credential-redaction';
import { configCredentialValues } from './config-credentials';

export {
  dryRunResultSchema,
  dryRunTraceEntrySchema,
  type DryRunResolution,
  type DryRunResult,
  type DryRunTraceEntry,
} from './dry-run/schemas';
export {
  RESERVED_FIXTURE_KEYS,
  createDryRunStubScaffold,
  dryRunStubValueSchema,
  dryRunStubsSchema,
  dryRunIterationStubsSchema,
  type DryRunIterationStubs,
  loadDryRunStubs,
  writeDryRunStubScaffold,
  type DryRunStubValue,
  type DryRunStubs,
} from './dry-run/stubs';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  cachedLog ??= createLogger('workflow.dry-run');
  return cachedLog;
}

function checkoutConsumerBindings(node: DagNode) {
  if (isExecNode(node)) return node.with;
  if (!isAgentNode(node)) return undefined;
  return node.source.kind === 'command' ? node.source.with : readComposedBindings(node);
}

/** Producers some node binds with `$<node>.execution.checkoutStart`, at any depth. */
function collectCheckoutProducers(
  nodes: readonly DagNode[],
  into = new Set<string>()
): Set<string> {
  for (const node of nodes) {
    if (isLoopGroupNode(node)) collectCheckoutProducers(node.loop_group.nodes, into);
    const nodeWith = checkoutConsumerBindings(node);
    for (const value of Object.values(nodeWith ?? {})) {
      const producer =
        typeof value === 'string' ? parseWholeExecutionCheckoutRef(value) : undefined;
      if (producer !== undefined) into.add(producer);
    }
  }
  return into;
}

/**
 * The outcome the simulated run completes with, read as the completion write reads it.
 * Null unless the simulation completed and the returns node's value is a stubbed or
 * executed one that satisfies its schema: a placeholder output is not an outcome.
 */
function resolveDryRunOutcome(
  workflow: ResolvedWorkflow,
  outputs: ReadonlyMap<string, NodeOutput>,
  consumedStubs: ReadonlySet<string>,
  execCode: boolean
): RunCompletedOutcome | null {
  const declared = declaredOutcome(workflow);
  const returns = workflow.returns;
  if (declared === undefined || returns === undefined) return null;

  const returned = workflow.nodes.find(node => node.id === returns);
  const selectedNode = returned && outputContractNode(returned);
  if (selectedNode === undefined) return null;
  if (!consumedStubs.has(selectedNode.id) && !(execCode && isExecNode(selectedNode))) return null;

  const selectedOutput = outputs.get(returns);
  if (selectedOutput?.state !== 'completed' || !('structuredOutput' in selectedOutput)) return null;

  const structured = selectedOutput.structuredOutput;
  if (
    selectedNode.output_format === undefined ||
    !validateNodeOutput(selectedNode, structured).valid
  ) {
    return null;
  }
  if (!isRecord(structured) || !Object.hasOwn(structured, declared.field)) return null;

  const outcome = outcomeFromValue(declared.form, structured[declared.field]);
  return 'invalid' in outcome ? null : outcome;
}

interface DryRunOptions {
  workflow: ResolvedWorkflow;
  userMessage: string;
  cwd: string;
  stubs?: DryRunStubs;
  iterationStubs?: DryRunIterationStubs;
  /**
   * Caller-SUPPLIED input values, already validated against the workflow's declared
   * `inputs:` and pack settings at the invocation gate (`resolveTopLevelInputs`) — the
   * same contract a real run enforces before any cost. Pack settings and declared
   * defaults are layered under them here, by the function a real run starts with
   * (`resolveRunStartInputs`), so the effective `$INPUTS` map cannot diverge between
   * simulation and execution (#2610). A dry run has no item to read from, so an unsupplied
   * `result_of` input previews as `null` and an unsupplied `history_of` input as `[]`: the
   * values an item with no such run gives.
   */
  inputs?: Record<string, JsonValue>;
  /**
   * Where exec-code nodes execute. Undefined means `cwd` — the direct
   * `--dry-run --exec-code` path. `workflow test` supplies an isolated scratch
   * worktree so a fixture verdict cannot depend on the caller's tree state (#2851).
   */
  execWorkspace?: string;
  /**
   * Where named scripts and command files are READ from. Undefined means live off
   * `cwd`, which is the direct `--dry-run` path; `workflow test` passes the roots of
   * the source capture it froze for the invocation (#2851).
   */
  sourceRoots?: WorkflowSourceRoots;
  /** Where the project's pack settings are read. Undefined means `cwd`. */
  packSettings?: PackSettingsSource;
  /** Where a `file` setting's path is looked for. Undefined means `cwd`. */
  settingFiles?: SettingFiles;
  execCode?: boolean;
  /** The project's state documents executed code starts with, by name; none when omitted. */
  state?: DryRunState;
  /** Fill reached nodes without explicit stubs using schema-valid deterministic placeholders. */
  defaultStubs?: boolean;
  /**
   * The install's resolved config and AI profile. Supplying them is what makes the
   * per-node provider/model report match what a real run would do; without them the
   * report falls back to the bare default assistant with no tier or alias resolution.
   * Config also supplies project environment values and protected credential provenance.
   */
  config?: WorkflowConfig;
  aiProfile?: ResolvedAiProfile;
}

function createDryRunContext(
  options: DryRunOptions,
  tempRoot: string,
  inputs: Readonly<Record<string, JsonValue>>
): DryRunContext {
  const assistantModels = options.config ? assistantModelDefaults(options.config) : {};
  const outcomeList: OutcomeList = [];
  return {
    envVars: options.config?.envVars,
    protectedEnvKeys: options.config?.protectedEnvKeys,
    protectedCredentialValues: options.config?.protectedCredentialValues,
    workflow: options.workflow,
    userMessage: options.userMessage,
    cwd: options.cwd,
    execWorkspace: options.execWorkspace ?? options.cwd,
    sourceRoots:
      options.sourceRoots ??
      liveSourceRoots(
        options.cwd,
        options.config ? workflowSourceConfigFrom(options.config) : DEFAULT_WORKFLOW_SOURCE_CONFIG
      ),
    stubs: options.stubs ?? {},
    iterationStubs: options.iterationStubs ?? {},
    checkoutProducers: collectCheckoutProducers(options.workflow.nodes),
    inputs: { values: inputs, declaration: inputDeclaration(options.workflow) },
    loopBodyScopes: [],
    loopGroupPath: [],
    typedOutputs: [],
    nodeOutcomes: { recorded: outcomeList, firstFailedNode: null },
    outcomeList,
    unlistedNodes: new Set(),
    generatedOutputs: new WeakSet(),
    // Laid out as a run's own, so a pointer into it is checked by the run's check.
    outputRoot: tempRoot,
    artifactsDir: getRunArtifactsDirForRoot(tempRoot, DRY_RUN_ID),
    stateDir: join(tempRoot, 'state'),
    logDir: join(tempRoot, 'logs'),
    store: dryRunStore(join(tempRoot, 'store'), {
      workflowName: options.workflow.name,
      cwd: options.cwd,
      state: options.state,
    }),
    execCode: options.execCode ?? false,
    defaultStubs: options.defaultStubs ?? false,
    trace: [],
    computed: new Map(),
    consumedStubs: new Set<string>(),
    missingStubs: new Set<string>(),
    toleratedMissingStubs: new Set<string>(),
    scope: resolveWorkflowModelScope(
      options.workflow,
      options.config?.assistant,
      assistantModels,
      options.aiProfile
    ),
    assistantModels,
    ...(options.aiProfile ? { aiProfile: options.aiProfile } : {}),
    sessionScope: {
      nodes: options.workflow.nodes,
      entry: new Map(),
      handles: new Map(),
      bodyCursors: undefined,
    },
  };
}

export class DryRunProbeTreeSurvivedError extends Error {
  constructor(tempRoot: string, workspace: string, cause: Error) {
    super(
      `Dry-run probe tree could not be stopped; retained scratch at '${tempRoot}' and execution checkout '${workspace}': ${cause.message}`,
      { cause }
    );
    this.name = 'DryRunProbeTreeSurvivedError';
  }
}

/** A walk's result, and what only the fixture check reads from the same walk. */
export interface DryRunSimulation {
  readonly result: DryRunResult;
  /**
   * The value each `bash` or `script` node's executed code returned, as a real run would
   * record it; in a loop, the last one. A node nothing was executed for has no entry, so a
   * value that only repeats a stub never appears. Kept out of `result`, which
   * `workflow dry-run --json` prints and which already carries the output as text.
   */
  readonly computed: ReadonlyMap<string, JsonValue>;
}

/**
 * Simulate a workflow and return what an operator may see of it. Only executed code can read
 * a secret, so a simulation of stubs alone is returned as it is.
 */
export async function dryRunWorkflow(options: DryRunOptions): Promise<DryRunResult> {
  const { result } = await simulateWorkflow(options);
  return options.execCode
    ? shownDryRunResult(result, configCredentialValues(options.config ?? {}))
    : result;
}

/**
 * The simulation as it ran, for a caller that compares values: failure reasons are masked, and
 * outputs and resolved text are not. What it shows of those goes through `shownDryRunResult`.
 */
export async function simulateWorkflow(options: DryRunOptions): Promise<DryRunSimulation> {
  const iterationStubs = dryRunIterationStubsSchema.parse(options.iterationStubs ?? {});
  assertDisjointStubs(options.stubs ?? {}, iterationStubs);
  options = { ...options, iterationStubs };
  const tempRoot = join(getArchonTempPath(), `dry-run-${randomUUID()}`);
  // The same layering a real run fixes at its start: pack defaults, then declared
  // defaults, then the project's `.archon/packs/` file, then supplied values.
  const { inputs } = await resolveRunStartInputs(
    options.packSettings ?? { root: options.cwd },
    options.settingFiles ?? { root: options.cwd },
    options.workflow,
    options.inputs
  );
  const unread = unsuppliedItemInputs(options.workflow, inputs);
  const ctx = createDryRunContext(options, tempRoot, {
    ...Object.fromEntries(
      [...unread].map(([name, spec]) => [name, spec.kind === 'history' ? [] : null])
    ),
    ...inputs,
  });
  const outputs = new Map<string, NodeOutput>();
  let notices: DryRunResult['notices'];
  let fires: DryRunResult['fires'];
  try {
    // A simulation belongs to no registered project, so only the inputs can name its
    // repository; with neither, its scripts are told there is none.
    const repository = JSON.stringify(
      runRepositorySource(options.workflow, ctx.inputs.values, null)
    );
    // Executed code can diff against the commit, so it gets the one its workspace stands at.
    // A preview starts no Git process.
    const startCommit = ctx.execCode
      ? ((await readHead(ctx.execWorkspace))?.commit ?? null)
      : 'dry-run-start-commit';
    const secrets = ctx.execCode ? configCredentialValues(ctx) : [];
    await runWithSecrets(secrets, () =>
      runWithRunScope({ adoptedRunDir: undefined, repository, startCommit }, () =>
        simulateNodes(options.workflow.plan, outputs, ctx)
      )
    );
    notices = await ctx.store.notices();
    fires = await ctx.store.fires();
  } finally {
    await releaseSimulationScratch(ctx, tempRoot);
  }

  const summary = options.workflow.plan.sinks
    .map(nodeId => outputs.get(nodeId))
    .find(output => output?.state === 'completed' && output.output.trim())?.output;
  const outcome = simulationOutcome(ctx, outputs);
  const completedOutcome =
    outcome === 'completed'
      ? resolveDryRunOutcome(options.workflow, outputs, ctx.consumedStubs, ctx.execCode)
      : null;
  const result = dryRunResultSchema.parse({
    workflow: options.workflow.name,
    outcome,
    declaresOutcome: declaredOutcome(options.workflow) !== undefined,
    authoredOutcome: completedOutcome?.kind === 'boolean' ? completedOutcome.value : null,
    completedOutcome: completedOutcome?.value ?? null,
    trace: ctx.trace,
    missingStubs: [...ctx.missingStubs].sort(),
    toleratedMissingStubs: [...ctx.toleratedMissingStubs].sort(),
    unusedStubs: [...new Set([...Object.keys(ctx.stubs), ...Object.keys(ctx.iterationStubs)])]
      .filter(id => !ctx.consumedStubs.has(id))
      .sort(),
    notices,
    fires,
    ...(summary ? { summary } : {}),
  });
  return { result, computed: ctx.computed };
}

function simulationOutcome(
  ctx: DryRunContext,
  outputs: ReadonlyMap<string, NodeOutput>
): DryRunResult['outcome'] {
  // An operational failure fails the run even when a peer paused or cancelled it.
  if (firstOperationalFailure(ctx.trace) !== undefined) return 'failed';
  if (ctx.halted !== undefined) return ctx.halted;
  return [...outputs.values()].some(output => output.state === 'failed') ? 'failed' : 'completed';
}

async function releaseSimulationScratch(ctx: DryRunContext, tempRoot: string): Promise<void> {
  if (ctx.survivingProbeTree)
    throw new DryRunProbeTreeSurvivedError(
      tempRoot,
      ctx.execWorkspace,
      new Error(
        ctx.trace
          .filter(entry => entry.state === 'failed')
          .map(entry => entry.reason)
          .join('\n')
      )
    );
  // Cleanup I/O must not replace a finished simulation's verdict.
  await rm(tempRoot, { recursive: true, force: true }).catch((error: unknown) => {
    getLog().warn(
      { tempRoot, error: error instanceof Error ? error.message : String(error) },
      'dry_run.temp_cleanup_failed'
    );
  });
}

export function formatDryRunTrace(result: DryRunResult): string {
  const lines = [
    `Dry-run: ${result.workflow}`,
    '',
    ...result.trace.flatMap(formatDryRunTraceEntry),
  ];
  if (result.notices.length > 0) lines.push('', ...result.notices.map(formatDryRunNotice));
  if (result.fires.length > 0) lines.push('', ...result.fires.flatMap(formatDryRunFire));
  lines.push(
    '',
    `Simulation outcome: ${result.outcome}`,
    `Authored outcome: ${result.declaresOutcome ? (result.completedOutcome ?? 'none') : 'undeclared'}`
  );
  if (result.missingStubs.length > 0)
    lines.push(`Missing stubs: ${result.missingStubs.join(', ')}`);
  if (result.unusedStubs.length > 0) lines.push(`Unused stubs: ${result.unusedStubs.join(', ')}`);
  if (result.summary) lines.push(`Summary: ${result.summary}`);
  return lines.join('\n');
}

/** The part of a trace entry its first line renders: identity, status and reason. */
export type DryRunTraceSummary = Pick<DryRunTraceEntry, 'nodeId' | 'nodeType' | 'state'> & {
  readonly iteration?: number;
  readonly attempts?: number;
  readonly reason?: string;
};

/**
 * What a failed fixture publishes per node: identity, status and the engine's own reason,
 * never resolved text, outputs or skip conditions, which can carry input values. A failed
 * node's reason is its diagnostic, which the fixture reports in `nodeFailures`. An output is
 * shown only in the fixture's failure reason, masked, for a part the fixture names.
 */
export function summarizeTraceEntry(entry: DryRunTraceEntry): DryRunTraceSummary {
  return {
    nodeId: entry.nodeId,
    nodeType: entry.nodeType,
    state: entry.state,
    ...(entry.iteration ? { iteration: entry.iteration } : {}),
    ...(entry.attempts ? { attempts: entry.attempts } : {}),
    ...(entry.state !== 'failed' && entry.reason ? { reason: entry.reason } : {}),
  };
}

/** One trace entry's status line; `workflow test` prints these under a failed fixture. */
export function formatDryRunTraceLine(entry: DryRunTraceSummary): string {
  const suffix = entry.reason ? ` — ${entry.reason}` : '';
  const iteration = entry.iteration ? ` [iteration ${String(entry.iteration)}]` : '';
  const attempts = entry.attempts
    ? ` [${String(entry.attempts)} attempt${entry.attempts === 1 ? '' : 's'}]`
    : '';
  return `${entry.state.toUpperCase().padEnd(9)} ${entry.nodeId} (${authoredNodeWord(entry.nodeType)})${iteration}${attempts}${suffix}`;
}

function formatDryRunNotice({ node, text, labels }: DryRunResult['notices'][number]): string {
  const from = node === null ? '' : ` from ${node}`;
  const tags = Object.entries(labels).map(([key, value]) => ` [${key}=${value}]`);
  return `Notice (not sent)${from}: ${text}${tags.join('')}`;
}

function formatDryRunTraceEntry(entry: DryRunTraceEntry): string[] {
  const reason =
    entry.state === 'skipped' ? `${entry.reason} (${formatSkipCause(entry.cause)})` : entry.reason;
  const lines = [formatDryRunTraceLine({ ...entry, reason })];
  if (entry.state === 'skipped' && entry.diagnostic)
    lines.push(`  diagnostic: ${entry.diagnostic}`);
  if (entry.lastCheck) lines.push(`  last check: ${entry.lastCheck.diagnostic}`);
  if (entry.resolution) lines.push(...formatDryRunResolution(entry.resolution));
  if (entry.session) {
    const dropped = entry.session.dropped ? ` (dropped ${entry.session.dropped.join(', ')})` : '';
    lines.push(`  session: continues ${entry.session.continues}${dropped}`);
  }
  if (entry.resolvedText) lines.push(`  resolved: ${entry.resolvedText}`);
  if (entry.attentionAsk) lines.push(`  ask: ${JSON.stringify(entry.attentionAsk)}`);
  if (entry.output !== undefined) lines.push(`  output: ${entry.output}`);
  return lines;
}

function formatDryRunResolution(resolution: DryRunResolution): string[] {
  const lines: string[] = [];
  const authored = resolution.authoredIn ? ` [from ${resolution.authoredIn}]` : '';
  const model = resolution.model ?? '(provider default)';
  lines.push(
    `  runs on: ${resolution.provider} (${resolution.providerFrom}) / ${model} (${resolution.modelFrom})${authored}`
  );
  if (resolution.effort) lines.push(`  effort: ${resolution.effort} (${resolution.effortFrom})`);
  if (resolution.providerConflict) {
    const c = resolution.providerConflict;
    lines.push(
      `  warning: declares provider '${c.declared}' but model '${c.modelRef}' resolves to '${c.resolved}' — using '${c.resolved}'`
    );
  }
  return lines;
}
