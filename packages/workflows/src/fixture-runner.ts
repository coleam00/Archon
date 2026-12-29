/**
 * Declared-data dry-run fixtures (#2772).
 *
 * A fixture is a `<name>.stubs.yaml` file in a `fixtures/` directory next to a
 * workflow YAML. Reserved top-level keys carry the invocation requirements and
 * the expected outcome, so a fixture runner needs no prose conventions:
 *
 *   fixture:
 *     expect: completed          # or failed / paused / cancelled
 *     fail-node: gate-ready      # required iff expect: failed; a list names the
 *                                # exact failed set (a loop body failure is two
 *                                # entries: the node and its group)
 *     reached: [review__docs]    # nodes that must complete or be stubbed, under any expect
 *     inputs:                    # caller-supplied declared-input values
 *       branch: "task-123"
 *     resolved-text-contains:    # fragments that must appear in a reached node's resolved text
 *       implement: "task-123"
 *     wait-labels:               # exact resolved labels of an attention wait
 *       review: { area: delivery }
 *     session-continues:         # the session a named resume's first reached turn
 *       report: fix              # continues: its source, or a newer upstream resumer
 *     state:                     # state documents executed code finds, by name (exec-code only)
 *       review/ledger: { seen: [] }
 *   exec-code: false             # opt into unstubbed executable bodies and loop probes
 *
 * Every remaining key is a node-id → stub-output entry, exactly what
 * `workflow run --dry-run --stubs` accepts. The only execution path is
 * `dryRunWorkflow`, so a fixture can never trigger a real run or provider call.
 *
 * A fixture run reproduces both halves of a real run's source/target split (#2851).
 * SOURCE — named scripts and command files — resolves through one frozen
 * {@link captureWorkflowSource} taken per invocation, the same mechanism `workflow run`
 * uses, so a fixture cannot pass on a workflow whose capture would break the real run.
 * The TARGET that `exec-code: true` nodes execute against is a scratch worktree of the
 * caller repo's HEAD (see {@link withExecWorkspace}), never the operator's tree.
 */
import { readdir, realpath, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { createLogger, getArchonTempPath, isPathInside } from '@archon/paths';
import { execFileAsync } from '@archon/git';
import { runWorktreeCommand } from '@archon/git/worktree-command';
import { readBundleIndex } from './defaults/bundle-inventory';
import { isBinaryBuild } from './defaults/bundled-defaults';
import {
  RESERVED_FIXTURE_KEYS,
  dryRunStubsSchema,
  dryRunIterationStubsSchema,
  type DryRunIterationStubs,
  dryRunResultSchema,
  dryRunWorkflow,
  DryRunProbeTreeSurvivedError,
  formatDryRunTraceLine,
  summarizeTraceEntry,
  type DryRunResult,
  type DryRunTraceEntry,
  type DryRunTraceSummary,
  type DryRunStubs,
} from './dry-run';
import type { WorkflowWithSource } from './schemas/workflow';
import type { WorkflowConfig } from './deps';
import type { ResolvedAiProfile } from './model-validation';
import { resolveTopLevelInputs } from './utils/workflow-requirements';
import {
  captureWorkflowSource,
  capturedSourceRoots,
  liveSourceRoots,
  type WorkflowSourceConfig,
  type WorkflowSourceRoots,
} from './workflow-source';
import type { LiveWorkflowSourceRoots } from './workflow-source/roots';
import { listTree } from './workflow-source/tree';
import { FIXTURE_SUFFIX, FIXTURES_DIR } from './fixture-layout';
import { parseYaml } from './loader';
import { attentionLabelsSchema } from './schemas/wait-node';
import {
  fixtureReachedFailure,
  fixtureResolvedTextFailure,
  fixtureSessionContinuesFailure,
  fixtureWaitLabelsFailure,
} from './fixture-expectations';
import { assertDisjointStubs } from './dry-run/stubs';
import { firstOperationalFailure } from './dry-run/context';
import { dryRunStateSchema } from './dry-run/store';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  cachedLog ??= createLogger('workflow.fixture-runner');
  return cachedLog;
}

export const fixtureDeclarationSchema = z
  .object({
    expect: dryRunResultSchema.shape.outcome.default('completed'),
    // The outcome the run completes with: `succeeded`/`failed` for a boolean
    // `returns.outcome`, the value itself for an enum one.
    authored: z.string().min(1).optional(),
    // A single node id, or the exact set of failed entries when one failure
    // implies another — a node failing inside a loop_group fails the group
    // too, so that shape is always two entries and was inexpressible before.
    'fail-node': z.union([z.string(), z.array(z.string()).nonempty()]).optional(),
    reached: z.array(z.string()).optional(),
    inputs: z.record(z.string(), z.string()).optional(),
    'resolved-text-contains': z.record(z.string(), z.string()).optional(),
    'wait-labels': z.record(z.string(), attentionLabelsSchema).optional(),
    'session-continues': z.record(z.string(), z.string()).optional(),
    'iteration-stubs': dryRunIterationStubsSchema.optional(),
    state: dryRunStateSchema.optional(),
  })
  .strict()
  .refine(decl => decl.expect !== 'failed' || decl['fail-node'] !== undefined, {
    message: "fail-node is required when expect is 'failed'",
  });
export type FixtureDeclaration = z.infer<typeof fixtureDeclarationSchema>;

export interface ParsedFixtureFile {
  declaration: FixtureDeclaration;
  execCode: boolean;
  stubs: DryRunStubs;
  iterationStubs: DryRunIterationStubs;
}

/** Split reserved metadata keys from node stubs; invalid metadata is a hard error, never silently stripped — a real node id could collide with a reserved key. */
export function parseFixtureFile(text: string, path: string): ParsedFixtureFile {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(text);
  } catch (error) {
    throw new Error(`Failed to parse fixture '${path}': ${(error as Error).message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid fixture '${path}': expected one YAML mapping`);
  }

  const { fixture, 'exec-code': execCode = false } = parsed as Record<string, unknown>;
  if (typeof execCode !== 'boolean') {
    throw new Error(`Invalid fixture '${path}': 'exec-code' must be true or false`);
  }
  const block = fixtureDeclarationSchema.safeParse(fixture ?? {});
  if (!block.success) {
    const issues = block.error.issues
      .map(issue => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid fixture '${path}': 'fixture' block — ${issues}`);
  }
  const declaration = block.data;
  if (declaration.state !== undefined && !execCode)
    throw new Error(
      `Invalid fixture '${path}': 'state' needs 'exec-code: true'; without it no code runs that could read it`
    );

  const nodeStubs = Object.entries(parsed).filter(([key]) => !RESERVED_FIXTURE_KEYS.has(key));
  const stubsResult = dryRunStubsSchema.safeParse(Object.fromEntries(nodeStubs));
  if (!stubsResult.success) {
    const issues = stubsResult.error.issues
      .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid fixture '${path}': ${issues}`);
  }
  const iterationStubs = validateFixtureStubOwnership(
    path,
    stubsResult.data,
    declaration['iteration-stubs']
  );
  return { declaration, execCode, stubs: stubsResult.data, iterationStubs };
}

function validateFixtureStubOwnership(
  path: string,
  stubs: DryRunStubs,
  authored: DryRunIterationStubs | undefined
): DryRunIterationStubs {
  const iterationStubs = authored ?? {};
  try {
    assertDisjointStubs(stubs, iterationStubs);
  } catch (error) {
    throw new Error(`Invalid fixture '${path}': ${(error as Error).message}`);
  }
  return iterationStubs;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

interface DiscoveredFixture {
  /** Display path relative to its discovery scope root, e.g. `sdlc-reference/land/fixtures/waiting.stubs.yaml`. */
  readonly label: string;
  /** Directory segments between the scope root and `fixtures/`, e.g. `['sdlc-reference', 'land']`. */
  readonly dirs: readonly string[];
  /** As walked below the scope root, so through any link a pack is reached by. */
  readonly path: string;
  /** The same file with every link resolved. */
  readonly realPath: string;
  readonly workflowNames: readonly string[];
}

/**
 * Collect every `*.yaml` sibling of a `fixtures/` dir and read its declared workflow
 * names. Sorted: these names reach the operator in a no-matching-workflow failure.
 */
async function workflowNamesBeside(fixturesDir: string): Promise<string[]> {
  const parent = join(fixturesDir, '..');
  const names: string[] = [];
  for (const entry of await readdir(parent)) {
    if (!entry.endsWith('.yaml') && !entry.endsWith('.yml')) continue;
    try {
      const doc = parseYaml(await Bun.file(join(parent, entry)).text());
      if (
        doc !== null &&
        typeof doc === 'object' &&
        typeof (doc as { name?: unknown }).name === 'string'
      ) {
        names.push((doc as { name: string }).name);
      }
    } catch (error) {
      getLog().debug(
        { file: entry, error: (error as Error).message },
        'fixture_runner.sibling_workflow_read_failed'
      );
    }
  }
  // Sorted, not merely deduped: two sibling workflow YAMLs beside one fixtures/ dir
  // would otherwise yield names in filesystem order, and these reach the operator in
  // a no-matching-workflow failure. Covered by the two-sibling test.
  return [...new Set(names)].sort();
}

/** Every fixture file directly inside one `fixtures/` directory. */
async function fixturesInDir(
  scopeRoot: string,
  workflowDir: string,
  fixturesDir: string
): Promise<DiscoveredFixture[]> {
  const dirs = relative(scopeRoot, workflowDir)
    .split(sep)
    .filter(segment => segment.length > 0);
  const workflowNames = await workflowNamesBeside(fixturesDir);
  // No catch: the walk already saw this directory, so a read failure here is a real
  // fault (EACCES/EIO), not an absence. Swallowing it would let `workflow test` exit 0
  // having silently skipped a directory instead of certifying it.
  const files = await readdir(fixturesDir);
  const realDir = await realpath(fixturesDir);
  return files
    .filter(file => file.endsWith(FIXTURE_SUFFIX))
    .map(file => ({
      label: [...dirs, FIXTURES_DIR, file].join('/'),
      dirs,
      path: join(fixturesDir, file),
      realPath: join(realDir, file),
      workflowNames,
    }));
}

/**
 * Every fixture below `start`, a directory in `scopeRoot`, on the walk that captures the
 * same scopes, so a linked pack's fixtures are found where its workflows load. A folder
 * inside a `fixtures/` directory is that fixture's data.
 */
async function fixturesBelow(scopeRoot: string, start: string): Promise<DiscoveredFixture[]> {
  if (!(await exists(start))) return [];
  const { dirs } = await listTree(start);
  const found: DiscoveredFixture[] = [];
  for (const dir of dirs) {
    const segments = dir.split(sep);
    if (segments.indexOf(FIXTURES_DIR) !== segments.length - 1) continue;
    const fixturesDir = join(start, dir);
    found.push(...(await fixturesInDir(scopeRoot, dirname(fixturesDir), fixturesDir)));
  }
  return found;
}

/**
 * Fixtures of every scope, in scope order and by label within a scope. The bundled root also
 * holds packs that do not ship, so there only the packs the bundle index lists are walked.
 */
async function discoverFixtures(
  scopes: readonly { root: string; bundled: boolean }[]
): Promise<DiscoveredFixture[]> {
  const seen = new Set<string>();
  const found: DiscoveredFixture[] = [];
  for (const { root, bundled } of scopes) {
    if (!(await exists(root))) continue;
    // Path targets are compared by real path, so the walk starts from the scope's own
    // (e.g. macOS /tmp → /private/tmp). Below it a linked pack keeps the path it is
    // walked by, which its label and scope come from.
    const scopeRoot = await realpath(root).catch(() => root);
    const starts = bundled
      ? (await readBundleIndex()).map(pack => join(scopeRoot, pack))
      : [scopeRoot];
    const walked = await Promise.all(starts.map(dir => fixturesBelow(scopeRoot, dir)));
    // `readdir` order differs between machines, and this order reaches the report a human
    // reads. This sort alone defines it; nothing downstream reorders.
    for (const fixture of walked.flat().sort((a, b) => (a.label < b.label ? -1 : 1))) {
      // Keyed on the scope-relative label, not the absolute path: an absolute path is
      // unique per scope by construction, so keying on it would never dedup anything and
      // a project copy of a bundled workflow would run both fixtures. The label is what
      // makes an override shadow the copy it overrides, matching how `workflow-discovery`
      // resolves the same scope chain for the workflow files themselves.
      if (seen.has(fixture.label)) continue;
      seen.add(fixture.label);
      found.push(fixture);
    }
  }
  return found;
}

export interface FixtureCheckResult {
  readonly fixture: string;
  readonly workflow: string;
  readonly expect: DryRunResult['outcome'];
  readonly outcome?: DryRunResult['outcome'];
  readonly completedOutcome?: DryRunResult['completedOutcome'];
  readonly pass: boolean;
  readonly failureReason?: string;
  readonly nodeFailures?: readonly Pick<
    Extract<DryRunTraceEntry, { state: 'failed' }>,
    'nodeId' | 'reason'
  >[];
  readonly missingStubs: readonly string[];
  /**
   * The subset of `missingStubs` a `trigger_rule: all_done` join tolerated (#2869).
   * Carried through from the dry run so a reader can tell a gap that never blocked
   * this fixture from one that would have — `missingStubs` alone cannot, and a
   * tolerated gap appears there on a PASSING fixture.
   */
  readonly toleratedMissingStubs: readonly string[];
  readonly unusedStubs: readonly string[];
  /** Each node's status, kept only on a failed fixture so passing output stays short. */
  readonly trace?: readonly DryRunTraceSummary[];
}

export interface FixtureReport {
  readonly results: readonly FixtureCheckResult[];
  readonly passed: number;
  readonly failed: number;
}

export interface RunFixturesOptions {
  workflows: readonly WorkflowWithSource[];
  cwd: string;
  /** Directory from which a relative fixture path target is interpreted; defaults to `cwd`. */
  targetCwd?: string;
  /** Source scopes corresponding to `workflows`; defaults to the live project, global, and bundled
   * scopes. Never a capture: its packs belong to its run, not to today's bundle index. */
  sourceRoots?: LiveWorkflowSourceRoots;
  /**
   * The install's command and default-loading policy, frozen with the capture so a repo
   * that points `commands.folder` outside `.archon/commands` still resolves its commands.
   *
   * Required, with no default — the same closed seam {@link capturedSourceRoots} enforces
   * one call deeper, for the same reason. A default here would let a caller that never
   * read the repo's config freeze a narrower set of directories than the real run takes,
   * which is exactly the divergence `workflowSourceConfigFrom` exists to prevent. A caller
   * that genuinely wants the standard folders passes `DEFAULT_WORKFLOW_SOURCE_CONFIG` and
   * says so.
   */
  sourceConfig: WorkflowSourceConfig;
  config?: WorkflowConfig;
  /** Resolve managed environment only for executable fixtures; failures belong to that result. */
  resolveExecConfig?: () => Promise<WorkflowConfig>;
  aiProfile?: ResolvedAiProfile;
  /**
   * Restrict to a workflow name, a pack or workflow-folder name, or a path (relative
   * or absolute) to any fixture-containing directory. Relative paths resolve from
   * `targetCwd`, then fall back to `cwd` when absent — a directory above a `fixtures/`
   * dir, the `fixtures/` dir itself, or an ancestor of one. Unresolved values error.
   */
  target?: string;
}

function isCallerRelativePathTarget(target: string): boolean {
  return (
    !isAbsolute(target) &&
    (target === '.' ||
      target === '..' ||
      target.startsWith('./') ||
      target.startsWith('../') ||
      target.startsWith('.\\') ||
      target.startsWith('..\\') ||
      target.includes('/') ||
      target.includes('\\'))
  );
}

/**
 * Run `fn` against ONE frozen capture of the caller's executable source (#2851).
 *
 * A real run freezes its source before it executes a node, and every later lookup goes
 * to the capture. Fixtures do the same, for the same two reasons: a `__file__`-relative
 * script resolved live can read and write the operator's checkout no matter where the
 * node executes, and a workflow that only breaks once captured — the failure class
 * `workflow-source.ts` documents — has to be reachable from `workflow test` or the
 * command cannot certify what it claims to.
 *
 * One capture per invocation, not per fixture: the capture copies live files, so taking
 * it once is also what makes the whole run a function of a single snapshot. Uncommitted
 * authoring is unaffected — the copy is of the working tree, not of HEAD.
 */
async function withCapturedFixtureSource<T>(
  cwd: string,
  sourceConfig: WorkflowSourceConfig,
  fn: (roots: WorkflowSourceRoots) => Promise<T>
): Promise<T> {
  const captureRoot = join(getArchonTempPath(), `fixture-source-${randomUUID()}`);
  let capture;
  try {
    capture = await captureWorkflowSource({
      sourceRoot: cwd,
      captureRoot,
      ...(sourceConfig.command_folder !== undefined
        ? { commandFolder: sourceConfig.command_folder }
        : {}),
      sourceConfig,
    });
  } catch (error) {
    throw new Error(
      `Fixtures could not freeze the workflow source in '${cwd}': ${(error as Error).message}`
    );
  }
  try {
    return await fn(capturedSourceRoots(capture.anchor));
  } finally {
    await rm(captureRoot, { recursive: true, force: true }).catch((error: unknown) => {
      getLog().warn(
        { captureRoot, error: error instanceof Error ? error.message : String(error) },
        'fixture_runner.source_capture_dispose_failed'
      );
    });
  }
}

/**
 * Run `fn` with an isolated execution workspace for an exec-code fixture (#2851).
 *
 * The workspace is a detached scratch worktree of the caller repo's HEAD, so executed
 * nodes see a clean checkout: pre-existing diffs and untracked files in the caller's
 * tree cannot leak into a fixture verdict, and anything executed code writes lands in
 * the scratch tree instead of the caller's checkout. A caller outside any git
 * repository is a hard failure — the only alternative would be executing in place,
 * which is exactly the dependency on tree state this prevents.
 */
async function withExecWorkspace<T>(
  cwd: string,
  fn: (workspace: string) => Promise<T>
): Promise<T> {
  // git worktree add creates the workspace path's leading directories itself.
  const workspace = join(getArchonTempPath(), `fixture-exec-${randomUUID()}`);
  try {
    await runWorktreeCommand(cwd, { run: 'add', path: workspace, checkout: 'HEAD', detach: true });
  } catch (error) {
    // Successful creation already proves checkout eligibility. Only diagnose a failure:
    // a separate preflight adds a git process to every fixture, while interpreting git's
    // error prose would make the distinction depend on its version or locale.
    try {
      await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd });
    } catch {
      throw new Error(
        `Exec-code fixtures require a git checkout to isolate execution; '${cwd}' is not inside a git repository`
      );
    }
    throw new Error(
      `Exec-code fixture could not create an isolated execution workspace from HEAD: ${(error as Error).message}`
    );
  }
  let treeSurvived = false;
  try {
    return await fn(workspace);
  } catch (error) {
    treeSurvived = error instanceof DryRunProbeTreeSurvivedError;
    throw error;
  } finally {
    if (!treeSurvived) await disposeExecWorkspace(cwd, workspace);
  }
}

/**
 * Disposal runs in `withExecWorkspace`'s `finally`, so nothing here may throw: an escaping
 * error would REPLACE the value `fn` already produced, and `checkFixture` would report a
 * cleanup message as the fixture's verdict. That is the same "a verdict depends on
 * incidental environment state" bug this module exists to remove, just relocated to the
 * exit path. Both failures are logged and the debris is left behind instead.
 */
async function disposeExecWorkspace(cwd: string, workspace: string): Promise<void> {
  try {
    await runWorktreeCommand(cwd, { run: 'remove', path: workspace, force: 'uncommitted' });
    return;
  } catch (error) {
    getLog().warn(
      { workspace, error: error instanceof Error ? error.message : String(error) },
      'fixture_runner.exec_workspace_dispose_failed'
    );
  }
  // The tree itself is disposable; rm covers the case where git cannot remove it (e.g. the
  // caller repo moved) and would otherwise leave it behind. `force: true` only suppresses
  // ENOENT — a permission error or a still-held handle still rejects.
  await rm(workspace, { recursive: true, force: true }).catch((error: unknown) => {
    getLog().warn(
      { workspace, error: error instanceof Error ? error.message : String(error) },
      'fixture_runner.exec_workspace_remove_failed'
    );
  });
}

/**
 * Run every discovered fixture through `dryRunWorkflow` and judge each against its
 * declaration. A fixture passes iff the outcome matches, a declared failure fails on
 * exactly the declared node, every declared reached node completes or is stubbed, and
 * no reached node lacked a stub. Unused stubs are a warning, not a failure — stubs for
 * conditionally-skipped branches are legitimate.
 */
export async function runFixtures(options: RunFixturesOptions): Promise<FixtureReport> {
  const roots = options.sourceRoots ?? liveSourceRoots(options.cwd);
  // Same scopes discovery reads; bundled only when enabled, or its fixtures fail unloaded.
  // A binary embeds its packs without fixtures, so it has no bundled folder to walk.
  const all = await discoverFixtures([
    ...(roots.project !== null
      ? [{ root: join(roots.project, '.archon', 'workflows'), bundled: false }]
      : []),
    { root: roots.globalWorkflows, bundled: false },
    ...(options.sourceConfig.load_default_workflows && !isBinaryBuild()
      ? [{ root: roots.bundledWorkflows, bundled: true }]
      : []),
  ]);

  const byName = new Map(options.workflows.map(ws => [ws.workflow.name, ws]));
  const selected = await selectFixtures(all, byName, options);

  const results = await withCapturedFixtureSource(
    options.cwd,
    options.sourceConfig,
    async captured => {
      const collected: FixtureCheckResult[] = [];
      for (const fixture of selected) {
        collected.push(...(await runOneFixture(fixture, byName, options, captured)));
      }
      return collected;
    }
  );

  return Object.freeze({
    results,
    passed: results.filter(r => r.pass).length,
    failed: results.filter(r => !r.pass).length,
  });
}

async function selectFixtures(
  all: DiscoveredFixture[],
  byName: ReadonlyMap<string, WorkflowWithSource>,
  options: RunFixturesOptions
): Promise<DiscoveredFixture[]> {
  let selected = all;
  if (options.target !== undefined) {
    const targetName = options.target;
    // A target resolves when it names a discovered workflow, a directory above a
    // fixtures dir (pack name or workflow folder), or a path containing fixtures.
    const targetFromInvocation = resolve(options.targetCwd ?? options.cwd, targetName);
    const targetDir =
      isCallerRelativePathTarget(targetName) && (await exists(targetFromInvocation))
        ? targetFromInvocation
        : resolve(options.cwd, targetName);
    // Canonicalize the target before the containment checks; a nonexistent target can
    // never contain a fixture, so keeping its resolved spelling there is safe. A target
    // that is a linked pack resolves to the link's destination, which holds only the real
    // path; one above the link holds only the walked path.
    const targetReal = await realpath(targetDir).catch(() => targetDir);
    // Name matching is gated on catalog membership: a workflow file can sit on disk with
    // a `fixtures/` dir beside it and still never load. Without the gate its name would
    // select fixtures the run cannot check, turning an unresolved target into a per-fixture
    // "no discovered workflow matches" failure instead of the documented exit-1 error. The
    // suggestion list below applies the same gate.
    const targetIsLoadedWorkflow = byName.has(targetName);
    selected = all.filter(
      fixture =>
        (targetIsLoadedWorkflow && fixture.workflowNames.includes(targetName)) ||
        fixture.dirs.includes(targetName) ||
        isPathInside(targetReal, fixture.path, { lexical: true }) ||
        isPathInside(targetReal, fixture.realPath, { lexical: true })
    );
    if (selected.length === 0) {
      // Suggest only workflows a discovered fixture actually targets AND that the catalog
      // loaded; the full catalog would point the user at workflows that cannot satisfy the
      // command, and a fixture beside an unloadable workflow would too.
      const names = [...new Set(all.flatMap(f => f.workflowNames))]
        .filter(name => byName.has(name))
        .sort()
        .join(', ');
      const hint =
        names.length > 0
          ? ` Name a workflow with fixtures (${names}), a workflow folder or pack name ` +
            'containing them, or a path to such a directory.'
          : all.length === 0
            ? ' No workflow in any discovery scope declares fixtures.'
            : ' Discovered fixtures target no workflow in the discovery catalog.';
      throw new Error(`No fixtures found for '${targetName}'.${hint}`);
    }
  }
  return selected;
}

async function runOneFixture(
  fixture: DiscoveredFixture,
  byName: Map<string, WorkflowWithSource>,
  options: RunFixturesOptions,
  captured: WorkflowSourceRoots
): Promise<FixtureCheckResult[]> {
  const notRun = (
    unnamed: string,
    expect: FixtureCheckResult['expect'],
    failureReason: string
  ): FixtureCheckResult => ({
    fixture: fixture.label,
    workflow: fixture.workflowNames[0] ?? unnamed,
    expect,
    pass: false,
    failureReason,
    missingStubs: [],
    toleratedMissingStubs: [],
    unusedStubs: [],
  });

  let parsed: ParsedFixtureFile;
  try {
    parsed = parseFixtureFile(await Bun.file(fixture.path).text(), fixture.path);
  } catch (error) {
    return [notRun('(unresolved)', 'completed', (error as Error).message)];
  }

  const targets = fixture.workflowNames.flatMap(name => byName.get(name) ?? []);
  if (targets.length === 0) {
    const names = fixture.workflowNames.join(', ') || 'none declared alongside';
    const reason = `no discovered workflow matches (${names})`;
    return [notRun('(none)', parsed.declaration.expect, reason)];
  }

  const out: FixtureCheckResult[] = [];
  for (const ws of targets) {
    out.push(await checkFixture(ws.workflow.name, ws, fixture, parsed, options, captured));
  }
  return out;
}

async function resolveFixtureConfig(
  options: RunFixturesOptions,
  execCode: boolean
): Promise<WorkflowConfig | undefined> {
  return execCode && options.resolveExecConfig ? options.resolveExecConfig() : options.config;
}

function fixtureOutcomeFailure(
  result: DryRunResult,
  declaration: FixtureDeclaration
): string | undefined {
  // A deadline, a probe that cannot start or a missing verdict means the fixture never
  // exercised what it declares, so no expectation, `failed` included, can match it.
  const operational = firstOperationalFailure(result.trace);
  if (operational !== undefined)
    return `operational failure at ${operational.nodeId} cannot satisfy the fixture`;
  if (result.outcome !== declaration.expect) {
    return `expected ${declaration.expect}, dry-run reported ${result.outcome}`;
  }
  if (declaration.expect === 'failed') {
    const failures = result.trace.filter(entry => entry.state === 'failed');
    const declared = declaration['fail-node'];
    const expected = (typeof declared === 'string' ? [declared] : [...(declared ?? [])]).sort();
    const actual = failures.map(f => f.nodeId).sort();
    if (expected.length !== actual.length || expected.some((id, i) => id !== actual[i])) {
      return (
        `expected exactly the failed trace entries [${expected.join(', ')}], got ` +
        (actual.join(', ') || '(none)')
      );
    }
  }
  if (declaration.authored !== undefined && result.completedOutcome !== declaration.authored) {
    return `expected authored outcome ${declaration.authored}, dry-run reported ${result.completedOutcome ?? (result.declaresOutcome ? 'none' : 'undeclared')}`;
  }
  return undefined;
}

async function checkFixture(
  workflowName: string,
  ws: WorkflowWithSource,
  fixture: DiscoveredFixture,
  parsed: ParsedFixtureFile,
  options: RunFixturesOptions,
  captured: WorkflowSourceRoots
): Promise<FixtureCheckResult> {
  const base = {
    fixture: fixture.label,
    workflow: workflowName,
    expect: parsed.declaration.expect,
  };
  try {
    const execCode = parsed.execCode;
    const inputs = resolveTopLevelInputs(ws.workflow, parsed.declaration.inputs);
    const config = await resolveFixtureConfig(options, execCode);
    const run = (workspace: string): Promise<DryRunResult> =>
      dryRunWorkflow({
        workflow: ws.workflow,
        userMessage: '',
        cwd: options.cwd,
        stubs: parsed.stubs,
        iterationStubs: parsed.iterationStubs,
        ...(inputs ? { inputs } : {}),
        execCode,
        ...(parsed.declaration.state ? { state: parsed.declaration.state } : {}),
        execWorkspace: workspace,
        sourceRoots: captured,
        ...(config ? { config } : {}),
        ...(options.aiProfile ? { aiProfile: options.aiProfile } : {}),
      });
    const result = execCode ? await withExecWorkspace(options.cwd, run) : await run(options.cwd);

    let failureReason =
      fixtureOutcomeFailure(result, parsed.declaration) ??
      fixtureReachedFailure(result, parsed.declaration) ??
      fixtureResolvedTextFailure(result, parsed.declaration) ??
      fixtureWaitLabelsFailure(result, parsed.declaration) ??
      fixtureSessionContinuesFailure(result, parsed.declaration);
    const blockingMissingStubs = result.missingStubs.filter(
      nodeId => !result.toleratedMissingStubs.includes(nodeId)
    );
    if (
      failureReason === undefined &&
      parsed.declaration.expect !== 'failed' &&
      blockingMissingStubs.length > 0
    ) {
      failureReason = `reached nodes without stubs: ${blockingMissingStubs.join(', ')}`;
    }

    return {
      ...base,
      outcome: result.outcome,
      completedOutcome: result.completedOutcome,
      nodeFailures: result.trace
        .filter(entry => entry.state === 'failed')
        .map(({ nodeId, reason }) => ({ nodeId, reason })),
      pass: failureReason === undefined,
      ...(failureReason !== undefined ? { failureReason } : {}),
      missingStubs: result.missingStubs,
      toleratedMissingStubs: result.toleratedMissingStubs,
      unusedStubs: result.unusedStubs,
      ...(failureReason !== undefined ? { trace: result.trace.map(summarizeTraceEntry) } : {}),
    };
  } catch (error) {
    return {
      ...base,
      pass: false,
      failureReason: (error as Error).message,
      missingStubs: [],
      toleratedMissingStubs: [],
      unusedStubs: [],
    };
  }
}

function traceLines(trace: readonly DryRunTraceSummary[] | undefined): string[] {
  if (trace === undefined) return [];
  return ['    trace:', ...trace.map(entry => `      ${formatDryRunTraceLine(entry)}`)];
}

export function formatFixtureReport(report: FixtureReport): string {
  if (report.results.length === 0) return 'No dry-run fixtures found.';
  const lines: string[] = [];
  for (const r of report.results) {
    const mark = r.pass ? '✔' : '✘';
    lines.push(`${mark} ${r.fixture} → ${r.workflow}`);
    if (r.outcome !== undefined) {
      lines.push(`    Simulation outcome: ${r.outcome}`);
      lines.push(`    Authored outcome: ${r.completedOutcome ?? 'none'}`);
    }
    if (r.failureReason) lines.push(`    ${r.failureReason}`);
    lines.push(...(r.nodeFailures ?? []).map(({ nodeId, reason }) => `    ${nodeId}: ${reason}`));
    lines.push(...traceLines(r.trace));
    if (r.unusedStubs.length > 0) {
      lines.push(`    warning: unused stubs — ${r.unusedStubs.join(', ')}`);
    }
    // A tolerated gap does not fail the fixture, so without this line a passing
    // run says nothing about the node it never verified.
    if (r.toleratedMissingStubs.length > 0) {
      lines.push(
        `    note: unstubbed all_done join(s) tolerated — ${r.toleratedMissingStubs.join(', ')}`
      );
    }
  }
  lines.push('', `${String(report.passed)} passed, ${String(report.failed)} failed`);
  return lines.join('\n');
}
