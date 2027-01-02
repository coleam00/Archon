/**
 * How the run's values reach a shell or script node's process: each as a file whose path
 * `ARCHON_ENV_FILES` lists under its key, and also inline in the environment when it fits in
 * one environment string. `archon:script`'s `input()` reads through that map. A literal
 * environment read of a value too large to be inline is refused before spawn, and so is a
 * `$INPUTS.<name>` or engine variable that cannot get a value. Both the run
 * (`buildNodeShellEnvironment`) and the dry run compose their env through it.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ENV_FILES_KEY,
  type ExecNodeEnvironmentContext,
  buildExecNodeEnvironment,
  hostCliEnvironment,
} from './exec-environment';
import { execInputReferences, lineAt, refusedReferences } from './exec-references';
import { scanEnvironmentReads, type ExecInputSource } from './exec-input-validation';
import { missingInputMessage, type InputDeclaration } from './output-ref';
import { currentNodeScratchDir } from './workflow-variables';
import { USER_CONTROLLED_VARIABLES } from './user-controlled-variables';
import { inputEnvKey, type DagNode } from './schemas';
import { inputEnvVars, type ShellInputContext } from './dag/references';
import type { RunLayersContext } from './dag/run-context';

/** Linux `MAX_ARG_STRLEN`: 32 pages, counting the string's trailing NUL. */
const LINUX_ENV_STRING_LIMIT = 131_072;

/**
 * Whether `KEY=value` is too large to pass inline. The Linux rule applies on every
 * platform: a container run is always Linux, its env also travels on the host as
 * `docker exec -e KEY=VALUE` argv strings, and a workflow that passes on a developer's
 * Mac must not fail on a Linux server. The total size of argv and env together (macOS's
 * ARG_MAX) is not checked.
 */
export function envStringTooLarge(key: string, value: string): boolean {
  return Buffer.byteLength(`${key}=${value}`, 'utf8') + 1 > LINUX_ENV_STRING_LIMIT;
}

/**
 * The env of every bash, script and until_bash process. Project env cannot shadow inputs,
 * engine-owned delivery keys (#2115), or the host CLI (#6525). The engine-built part goes
 * through {@link deliverNodeEnvironment}, which moves a value too large for the
 * environment to a file and refuses a literal read of it in `source`, the node's own body.
 */
export async function buildNodeShellEnvironment(
  node: DagNode,
  source: ExecInputSource,
  ctx: ShellInputContext & Pick<RunLayersContext, 'execContext'>,
  envVars: NodeJS.ProcessEnv | undefined,
  executionContext: Omit<ExecNodeEnvironmentContext, 'inputEnvKeys'>
): Promise<NodeJS.ProcessEnv> {
  const inputs = inputEnvVars(node, ctx);
  const managed = await deliverNodeEnvironment(
    {
      ...inputs.env,
      ...buildExecNodeEnvironment({ ...executionContext, inputEnvKeys: Object.keys(inputs.env) }),
    },
    {
      nodeId: node.id,
      source,
      names: inputs.names,
      declaration: ctx.inputs.declaration,
      scratchDir: currentNodeScratchDir(),
    }
  );
  return {
    ...envVars,
    ...managed,
    ...hostCliEnvironment(ctx.execContext, envVars ?? {}),
  };
}

export interface EnvDeliveryTarget {
  readonly nodeId: string;
  /** The node's own authored body, scanned for its references and environment reads. */
  readonly source: ExecInputSource;
  /**
   * Each input and binding key to its declared name. These keys and the user-controlled
   * variables are the run values.
   */
  readonly names: ReadonlyMap<string, string>;
  /** What the run's workflow declares, for the message about an input without a value. */
  readonly declaration: InputDeclaration;
  /** This invocation's `$NODE_SCRATCH_DIR`; a delivered file lives and dies with it. */
  readonly scratchDir: string | undefined;
}

/**
 * Every run value in `bag` (each input and binding `target.names` lists, and the
 * user-controlled variables) is also written to `<scratchDir>/archon-env/<KEY>`, and
 * `ARCHON_ENV_FILES` maps each key to its file, so reading the file works at every size. A
 * value too large for one environment string is left out of the environment: its key is set
 * to `''`, empty rather than deleted, so neither a project env value spread under it nor a
 * Bun child's `.env` loading can put another value back under the key.
 *
 * The engine's own keys (paths, ids, manifests) are bounded by construction and stay
 * inline. `bag` is the engine-built part of the env only: project env and the host's
 * environment are the operator's configuration and are not measured.
 *
 * @throws before writing anything when the body names `$INPUTS.<name>` or an engine variable
 *   where it cannot get a value, when it reads an oversized key literally through the
 *   environment, or when there is no scratch directory to deliver into; the node fails.
 */
export async function deliverNodeEnvironment(
  bag: NodeJS.ProcessEnv,
  target: EnvDeliveryTarget
): Promise<NodeJS.ProcessEnv> {
  assertReferencesDelivered(target);
  const values = Object.entries(bag).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && (target.names.has(entry[0]) || USER_CONTROLLED_KEYS.has(entry[0]))
  );
  // The bag already carries the empty map: buildExecNodeEnvironment reserves the key.
  if (values.length === 0) return bag;
  if (target.scratchDir === undefined)
    throw new Error(
      `Node '${target.nodeId}': there is no node scratch directory to deliver its run values through.`
    );
  const oversized = new Set(
    values.filter(([key, value]) => envStringTooLarge(key, value)).map(([key]) => key)
  );
  if (oversized.size > 0) {
    const reads = scanEnvironmentReads(target.source.text, target.source.runtime, [...oversized]);
    const literal = reads.find(read => read.via !== 'input' && oversized.has(read.name));
    if (literal !== undefined)
      throw new Error(
        literalReadRefusal(target, literal.name, bag[literal.name] ?? '', literal.line)
      );
  }
  const dir = join(target.scratchDir, 'archon-env');
  await mkdir(dir, { recursive: true });
  const files: Record<string, string> = {};
  const delivered: NodeJS.ProcessEnv = { ...bag };
  for (const [key, value] of values) {
    const file = join(dir, key);
    await writeFile(file, value, 'utf8');
    files[key] = file;
    if (oversized.has(key)) delivered[key] = '';
  }
  delivered[ENV_FILES_KEY] = JSON.stringify(files);
  return delivered;
}

/**
 * The load check refuses most of these first. This one also covers a run admitted before that
 * check, a script only the run resolves, and a declared input that has no value in this run.
 */
function assertReferencesDelivered({
  nodeId,
  source,
  names,
  declaration,
}: EnvDeliveryTarget): void {
  const [refused] = refusedReferences(nodeId, source);
  if (refused !== undefined) throw new Error(refused);
  for (const { name, offset } of execInputReferences(source)) {
    if (names.get(inputEnvKey(name)) === name) continue;
    throw new Error(
      `Node '${nodeId}' (${source.label} line ${String(lineAt(source.text, offset))}): ` +
        missingInputMessage(name, declaration, [...names.values()])
    );
  }
}

const USER_CONTROLLED_KEYS: ReadonlySet<string> = new Set(
  USER_CONTROLLED_VARIABLES.flatMap(group => group.names)
);

/** The read of `key`'s file that works at every size, written in the node's own language. */
function fileRead(key: string, runtime: ExecInputSource['runtime']): string {
  if (runtime === 'uv') return `open(json.loads(os.environ['${ENV_FILES_KEY}'])['${key}']).read()`;
  if (runtime === 'bun')
    return `readFileSync(JSON.parse(process.env.${ENV_FILES_KEY}).${key}, 'utf8')`;
  return `"$(cat "$(jq -r .${key} <<<"$${ENV_FILES_KEY}")")"`;
}

function literalReadRefusal(
  target: EnvDeliveryTarget,
  key: string,
  value: string,
  line: number
): string {
  const name = target.names.get(key);
  const what = name === undefined ? `'${key}'` : `input '${name}' (${key})`;
  const fix =
    name !== undefined && target.source.runtime === 'bun'
      ? `input('${name}') from 'archon:script'`
      : fileRead(key, target.source.runtime);
  return (
    `Node '${target.nodeId}' (${target.source.label} line ${String(line)}) reads ${what} from ` +
    `the environment, but this value is ${String(Buffer.byteLength(value, 'utf8'))} bytes, ` +
    `over the ${String(LINUX_ENV_STRING_LIMIT)} bytes Linux allows for one environment ` +
    `string, so the engine leaves ${key} empty. Read the file ${ENV_FILES_KEY} lists under ` +
    `${key} instead, which holds the value at every size: ${fix}.`
  );
}
