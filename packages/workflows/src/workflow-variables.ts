import { AsyncLocalStorage } from 'node:async_hooks';
import {
  ENGINE_VARIABLE_REF_SOURCE,
  type EngineControlledVariable,
} from './engine-controlled-variables';
import { shellEngineVariableToken } from './exec-references';
import { packDirOrThrow, type PackDirScope } from './pack-dir';
import { USER_CONTROLLED_VARIABLES } from './user-controlled-variables';
import {
  inputRefToken,
  OUTPUT_REF_SOURCE,
  substituteTemplate,
  templateToken,
  type InputScope,
  type TemplateToken,
} from './output-ref';

/**
 * The run-level values nodes receive while the run's DAG executes. Scoped rather than
 * passed down, because they are consumed at every substitution site and exec environment
 * several layers below the executor.
 */
export interface RunScope {
  /** The adopted run's artifact directory (#2747); undefined when this run adopted none. */
  adoptedRunDir: string | undefined;
  /** `ARCHON_RUN_REPOSITORY`: a `RunRepositorySource` as JSON, or `''` in a container. */
  repository: string;
  /** The commit of the run's `checkout_baseline`; null when it recorded none. */
  startCommit: string | null;
}

const runScopeContext = new AsyncLocalStorage<RunScope>();

/**
 * Entered around DAG execution. A child sub-run's `executeWorkflow` enters its own, which
 * shadows every value of the parent's.
 */
export function runWithRunScope<T>(scope: RunScope, fn: () => Promise<T>): Promise<T> {
  return runScopeContext.run(scope, fn);
}

/** The executing run's values; undefined outside a run. */
export function currentRunScope(): RunScope | undefined {
  return runScopeContext.getStore();
}

/**
 * Scope holding `$PACK_DIR`: the directory, inside the run's source roots, of the pack
 * whose workflow file authored the executing node. Scoped like the run's values, for
 * the same reason, but entered per node at dispatch (`nodePackDir`), so an included
 * block reads its own pack, never its includer's. `undefined` is a node outside any pack.
 */
const packDirContext = new AsyncLocalStorage<PackDirScope>();

export function runWithPackDir<T>(scope: PackDirScope, fn: () => Promise<T>): Promise<T> {
  return packDirContext.run(scope, fn);
}

/** The executing node's `$PACK_DIR` scope; undefined outside node dispatch. */
export function currentPackDir(): PackDirScope | undefined {
  return packDirContext.getStore();
}

/**
 * Scope holding `$NODE_SCRATCH_DIR`: the executing node invocation's own scratch
 * directory, entered per node at dispatch beside the pack-dir scope. The layer walker
 * creates the directory before entering and removes it when the invocation ends.
 */
const nodeScratchContext = new AsyncLocalStorage<string>();

export function runWithNodeScratch<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  return nodeScratchContext.run(dir, fn);
}

/** The executing node invocation's scratch directory; undefined outside node dispatch. */
export function currentNodeScratchDir(): string | undefined {
  return nodeScratchContext.getStore();
}

/** Matches what the substitution below replaces as `$PACK_DIR`. */
export const PACK_DIR_REFERENCE = /\$PACK_DIR/;

/**
 * The variables a wait's question fills: every run has them, and a resume keeps them, so
 * filling one can neither fail a run nor change the question while it waits for its answer.
 */
export const WAIT_QUESTION_VARIABLES = [
  'WORKFLOW_ID',
  'ARTIFACTS_DIR',
  'STATE_DIR',
] as const satisfies readonly EngineControlledVariable[];

/** A run's values for `WAIT_QUESTION_VARIABLES`. */
export interface WaitQuestionValues {
  workflowId: string;
  artifactsDir: string;
  stateDir: string | undefined;
}

const variableToken = (name: string, value: () => string): TemplateToken =>
  templateToken(`\\$${name}`, value);

function waitQuestionResolvers({
  workflowId,
  artifactsDir,
  stateDir,
}: WaitQuestionValues): Record<(typeof WAIT_QUESTION_VARIABLES)[number], () => string> {
  return {
    WORKFLOW_ID: () => workflowId,
    ARTIFACTS_DIR: () => artifactsDir,
    // The state directory is threaded from the executor to every substitution site; a site
    // that forgot to pass it would otherwise leave the variable literal (AI nodes) or empty
    // (shell nodes), silently writing state to the wrong place. Loud beats silent.
    STATE_DIR: () => {
      if (!stateDir) {
        throw new Error(
          '$STATE_DIR is referenced but no state directory was resolved for this run. ' +
            '$STATE_DIR is only available inside a workflow run; if you are seeing this from a workflow node, ' +
            'please report it as a bug.'
        );
      }
      return stateDir;
    },
  };
}

/** The tokens a wait's question fills its run's variables with. */
export function waitQuestionTokens(values: WaitQuestionValues): TemplateToken[] {
  const resolvers = waitQuestionResolvers(values);
  return WAIT_QUESTION_VARIABLES.map(name => variableToken(name, resolvers[name]));
}

const DECLARE_INPUT = "declare a workflow input and use '$INPUTS.<name>' instead";

/**
 * Variables Archon no longer fills in a text it renders, each with what to use instead. The
 * loader refuses a workflow that names one. A run admitted before that rule still resumes,
 * and gets empty text there, as it did before. Shell text is not rendered, so `until_bash`
 * still reads `$LOOP_PREV_OUTPUT` from its environment.
 */
const RETIRED_VARIABLES = {
  CONTEXT: DECLARE_INPUT,
  EXTERNAL_CONTEXT: DECLARE_INPUT,
  ISSUE_CONTEXT: DECLARE_INPUT,
  LOOP_PREV_OUTPUT:
    "read a loop node's previous round with '$LOOP_PREV.<id>.output' instead, naming the node",
} as const satisfies Record<string, string>;
type RetiredVariable = keyof typeof RETIRED_VARIABLES;

const retiredVariableToken = (resolve: (name: RetiredVariable) => string): TemplateToken =>
  templateToken(`\\$(${Object.keys(RETIRED_VARIABLES).join('|')})(?![A-Za-z0-9_])`, match =>
    resolve(match[1] as RetiredVariable)
  );

/**
 * Which retired variables a text Archon fills names, and what to use instead; undefined when
 * it names none. A node may have such a name, so its output reference is not one.
 */
export function retiredVariableProblem(text: string): string | undefined {
  const byReplacement = new Map<string, Set<string>>();
  substituteTemplate(text, [
    templateToken(OUTPUT_REF_SOURCE, match => match[0]),
    retiredVariableToken(name => {
      const replacement = RETIRED_VARIABLES[name];
      const names = byReplacement.get(replacement) ?? new Set();
      byReplacement.set(replacement, names.add(`'$${name}'`));
      return '';
    }),
  ]);
  if (byReplacement.size === 0) return undefined;
  return [...byReplacement]
    .map(
      ([replacement, names]) =>
        `names ${[...names].join(', ')}, which Archon no longer fills; ${replacement}`
    )
    .join('; and ');
}

/**
 * How a template's resolved values are embedded. `prompt`: raw. `shell`, for bash bodies and
 * `until_bash`: a node's output shell-quoted, and the engine's variables and inputs as reads
 * of the environment (exec-references.ts). `script`: raw. In `shell` and `script`,
 * user-controlled free text is left to env delivery (#2115).
 */
export type TextSurface = 'prompt' | 'shell' | 'script';

/**
 * Reference grammars resolved in the same pass as the workflow variables, so nothing a
 * variable inserts is scanned again (#4046). `before` wins a `$` a workflow variable could
 * also match; `after`
 * loses it (`$node.output` references).
 */
export interface TemplateReferences {
  /** What the template is, which decides how its workflow variables resolve too. */
  surface: TextSurface;
  before: readonly TemplateToken[];
  after: readonly TemplateToken[];
}

/**
 * Substitute workflow variables in a prompt, or in the executable text that
 * `options.references.surface` names.
 *
 * Supported variables:
 * - $WORKFLOW_ID - The workflow run ID
 * - $USER_MESSAGE, $ARGUMENTS - The user's trigger message
 * - $ARTIFACTS_DIR - External artifacts directory for this workflow run
 * - $STATE_DIR - External per-PROJECT cross-run state directory (shared by every
 *   workflow in the project; pre-created by the executor). Throws if referenced
 *   without a resolved value.
 * - $PACK_DIR - The directory of the pack that authored the node, in the run's source
 *   roots (see {@link runWithPackDir}). Throws when that workflow is not in a pack.
 * - $NODE_SCRATCH_DIR - The executing node invocation's own scratch directory (see
 *   {@link runWithNodeScratch}), removed when the invocation ends. Throws outside node
 *   dispatch.
 * - $ADOPTED_RUN_DIR (#2747) - The adopted run's artifact directory, resolved
 *   through its persisted `output_root`. Read-only by contract; throws if
 *   referenced without an adoption active.
 * - $TYPED_ARTIFACTS_FILE - The consumer's typed-artifact observation (JSON). Throws
 *   if referenced by a context that never materialized one (see below).
 * - $NODE_OUTCOMES_FILE - The consumer's node-outcome observation (JSON), delivered with
 *   the typed-artifact listing and throwing under the same rule.
 * - $BASE_BRANCH - The base branch (from config or auto-detected)
 * - $RUN_START_COMMIT - The commit of the run's `checkout_baseline` (see {@link RunScope}).
 *   Throws when the run recorded none.
 * - $DOCS_DIR - Documentation directory path (configured or default 'docs/')
 * - $INPUTS.<name> - Named sub-run inputs (#2470), supplied by a caller's `with:` on a
 *   `workflow:` node. Resolved from `options.inputs` in a prompt only; a name without a
 *   value THROWS. In a shell or script body, exec-references.ts owns it.
 *
 * Every variable and every `options.references` grammar resolves in one scan of the
 * template: a substituted value is inserted verbatim and never read as template syntax.
 */
export function substituteWorkflowVariables(
  prompt: string,
  workflowId: string,
  userMessage: string,
  artifactsDir: string,
  baseBranch: string,
  docsDir: string,
  options?: {
    stateDir?: string;
    inputs?: InputScope;
    /**
     * The consumer's typed-artifact observation path. Undefined means the caller never
     * supplied one (a coordination node, or a wiring bug) and a prompt that references
     * `$TYPED_ARTIFACTS_FILE` throws. An explicit `''` is a caller stating it has no
     * listing — the dry-run preview — and substitutes empty without throwing.
     */
    typedArtifactsFile?: string;
    /** The consumer's node-outcome observation path, under the same rule as `typedArtifactsFile`. */
    nodeOutcomesFile?: string;
    references?: TemplateReferences;
  }
): string {
  const engine: Record<EngineControlledVariable, () => string> = {
    ...waitQuestionResolvers({ workflowId, artifactsDir, stateDir: options?.stateDir }),
    // $ADOPTED_RUN_DIR (#2747) resolves only under an explicit adoption. A run
    // that references it without one throws — mirroring $BASE_BRANCH/$STATE_DIR —
    // because a literal or empty substitution would silently point work at
    // nothing instead of telling the author the run was never started with --adopt.
    ADOPTED_RUN_DIR: () => {
      const dir = currentRunScope()?.adoptedRunDir;
      if (!dir) {
        throw new Error(
          '$ADOPTED_RUN_DIR is referenced but this run did not adopt a prior run. ' +
            'Start it with `workflow run --workflow <name> --project <project> --adopt <run-id>` (adopt on runStart) ' +
            "to read an earlier run's artifacts by reference."
        );
      }
      return dir;
    },
    // A node with no pack directory fails: an empty path would point a read at the checkout.
    PACK_DIR: () => packDirOrThrow(currentPackDir()),
    // Outside node dispatch there is no invocation to own the directory, and an empty path
    // would point writes at the checkout.
    NODE_SCRATCH_DIR: () => {
      const dir = currentNodeScratchDir();
      if (dir === undefined) {
        throw new Error(
          '$NODE_SCRATCH_DIR is referenced outside a node invocation. ' +
            "It names the running node invocation's own scratch directory; " +
            'if you are seeing this from a workflow node, please report it as a bug.'
        );
      }
      return dir;
    },
    // $TYPED_ARTIFACTS_FILE is delivered by every executable invocation context (bash,
    // script, agent prompt, loop attempt), and to exec subprocesses as TYPED_ARTIFACTS_FILE.
    // A context that never supplied one must fail loudly: substituting '' would read as
    // "no typed artifacts", which is the exact silent-empty lookup this contract exists to
    // remove. An explicit empty string is different — a caller that knows it has no
    // listing (the dry-run preview) says so.
    TYPED_ARTIFACTS_FILE: () => {
      if (options?.typedArtifactsFile === undefined) {
        throw new Error(
          '$TYPED_ARTIFACTS_FILE is referenced but this invocation has no typed-artifact listing. ' +
            'It is available inside bash, script, agent and loop nodes; ' +
            'if you are seeing this from one of those, please report it as a bug.'
        );
      }
      return options.typedArtifactsFile;
    },
    // Delivered beside $TYPED_ARTIFACTS_FILE by the same invocation contexts, and absent
    // from the same ones, so it fails loudly for the same reason.
    NODE_OUTCOMES_FILE: () => {
      if (options?.nodeOutcomesFile === undefined) {
        throw new Error(
          '$NODE_OUTCOMES_FILE is referenced but this invocation has no node-outcome listing. ' +
            'It is available inside bash, script, agent and loop nodes; ' +
            'if you are seeing this from one of those, please report it as a bug.'
        );
      }
      return options.nodeOutcomesFile;
    },
    BASE_BRANCH: () => {
      if (!baseBranch) {
        throw new Error(
          'No base branch could be resolved for this run, but $BASE_BRANCH is referenced. ' +
            'For a new run, pass --base <branch>, set `worktree.baseBranch` in .archon/config.yaml, or set the codebase default branch. ' +
            'An isolated child that reused a branch without its original child run record has no known base; start a new parent run. ' +
            'See https://archon.diy/reference/variables/#base_branch-fail-fast'
        );
      }
      return baseBranch;
    },
    // An empty lower bound makes `git diff $RUN_START_COMMIT..HEAD` compare HEAD with itself
    // and report no changes, so a run without the commit fails the node instead.
    RUN_START_COMMIT: () => {
      const commit = currentRunScope()?.startCommit;
      if (!commit) {
        throw new Error(
          '$RUN_START_COMMIT is referenced but no starting commit was recorded for this run. ' +
            'Its checkout is not a Git repository, has no commit yet, or could not be read by Archon, as in a container. ' +
            'See https://archon.diy/reference/variables/#run_start_commit'
        );
      }
      return commit;
    },
    DOCS_DIR: () => docsDir,
  };
  const references = options?.references;
  const surface = references?.surface ?? 'prompt';
  // The pattern captures only the names of the record.
  const engineValue = (name: string): string => engine[name as EngineControlledVariable]();
  const tokens = [
    surface === 'shell'
      ? shellEngineVariableToken(prompt, engineValue)
      : templateToken(ENGINE_VARIABLE_REF_SOURCE, match => engineValue(match[1])),
  ];

  // In executable text, user-controlled variables stay literal: they are passed via
  // subprocess environment variables instead to prevent shell injection (#2115).
  if (surface === 'prompt') {
    tokens.push(
      ...USER_CONTROLLED_VARIABLES.filter(group => group.source === 'userMessage').flatMap(group =>
        group.names.map(name => variableToken(name, () => userMessage))
      )
    );
    tokens.push(
      // $INPUTS.<name> — named sub-run inputs (#2470). Prompts ONLY: a sub-run's input
      // value can derive from AI output (e.g. `with: {plan: $plan.output}`), the exact
      // user-controlled class that is kept out of executable text (#2115): a bash
      // body's reference is rendered as an environment read by `references.before`. A
      // name without a value THROWS (mirrors $node.output.field strictness) rather than
      // substituting ''.
      inputRefToken(options?.inputs)
    );
  }

  return substituteTemplate(prompt, [
    ...(references?.before ?? []),
    ...tokens,
    ...(references?.after ?? []),
    // After the node references, so `$CONTEXT.output` reads a node of that name. Shell and
    // script text keeps the name: there it can only be the author's own variable.
    ...(surface === 'prompt' ? [retiredVariableToken(() => '')] : []),
  ]);
}
