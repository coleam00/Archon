/**
 * How each engine-built env value reaches a shell or script node's process: inline, or,
 * when the value is too large for one environment string, as a file whose path is listed
 * under its key in `ARCHON_ENV_FILES`. `archon:script`'s `input()` reads through that map.
 * A literal read of a delivered key in the node's own body is refused before spawn. Both
 * the run (`buildNodeShellEnvironment`) and the dry run compose their env through it.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ENV_FILES_KEY,
  type ExecNodeEnvironmentContext,
  buildExecNodeEnvironment,
  hostCliEnvironment,
} from './exec-environment';
import { scanEnvironmentReads, type ExecInputSource } from './exec-input-validation';
import { currentNodeScratchDir } from './workflow-variables';
import type { DagNode } from './schemas';
import { inputEnvVars, type ShellInputContext } from './dag/references';
import type { RunLayersContext } from './dag/run-context';

/** Linux `MAX_ARG_STRLEN`: 32 pages, counting the string's trailing NUL. */
const LINUX_ENV_STRING_LIMIT = 131_072;
/** Windows' cap on one environment variable, in UTF-16 units, counting the NUL. */
const WINDOWS_ENV_STRING_LIMIT = 32_767;

/**
 * Whether `KEY=value` is too large to pass inline. The Linux rule applies on every
 * platform: a container run is always Linux, its env also travels on the host as
 * `docker exec -e KEY=VALUE` argv strings, and a workflow that passes on a developer's
 * Mac must not fail on a Linux server. Windows adds its own lower cap. The total size of
 * argv and env together (macOS's ARG_MAX) is not checked.
 */
export function envStringTooLarge(key: string, value: string): boolean {
  const entry = `${key}=${value}`;
  if (Buffer.byteLength(entry, 'utf8') + 1 > LINUX_ENV_STRING_LIMIT) return true;
  return process.platform === 'win32' && entry.length + 1 > WINDOWS_ENV_STRING_LIMIT;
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
    { nodeId: node.id, source, names: inputs.names, scratchDir: currentNodeScratchDir() }
  );
  return {
    ...envVars,
    ...managed,
    ...hostCliEnvironment(ctx.execContext, envVars ?? {}),
  };
}

export interface EnvDeliveryTarget {
  readonly nodeId: string;
  /** The node's own body, scanned for literal reads of a delivered key. */
  readonly source: ExecInputSource;
  /** Env key to the declared input name behind it; other keys are shown as themselves. */
  readonly names: ReadonlyMap<string, string>;
  /** This invocation's `$NODE_SCRATCH_DIR`; a delivered file lives and dies with it. */
  readonly scratchDir: string | undefined;
}

/**
 * The bag with every oversized value moved to `<scratchDir>/archon-env/<KEY>`, its key
 * set to `''` and `ARCHON_ENV_FILES` set to the JSON map of key to path. Empty rather than
 * deleted, so neither a project env value spread under it nor a Bun child's `.env` loading
 * can put another value back under the key.
 *
 * `bag` is the engine-built part of the env only (inputs and the engine's own keys):
 * project env and the host's environment are the operator's configuration and are not
 * measured.
 *
 * @throws before writing anything when the body reads a delivered key literally through
 *   the environment, or when there is no scratch directory to deliver into; the node fails.
 */
export async function deliverNodeEnvironment(
  bag: NodeJS.ProcessEnv,
  target: EnvDeliveryTarget
): Promise<NodeJS.ProcessEnv> {
  const oversized = Object.entries(bag).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && envStringTooLarge(entry[0], entry[1])
  );
  // The bag already carries the empty map: buildExecNodeEnvironment reserves the key.
  if (oversized.length === 0) return bag;
  if (target.scratchDir === undefined)
    throw new Error(
      `Node '${target.nodeId}': ${oversized.map(([key]) => key).join(', ')} is too large for ` +
        'the environment, and there is no node scratch directory to deliver it through.'
    );
  const dir = join(target.scratchDir, 'archon-env');
  const files = Object.fromEntries(oversized.map(([key]) => [key, join(dir, key)]));
  const reads = scanEnvironmentReads(
    target.source.text,
    target.source.runtime,
    oversized.map(([key]) => key)
  );
  const literal = reads.find(read => read.via === 'env' && files[read.name] !== undefined);
  if (literal !== undefined) {
    const value = bag[literal.name] ?? '';
    throw new Error(
      literalReadRefusal(target, literal.name, value, files[literal.name] ?? '', literal.line)
    );
  }
  await mkdir(dir, { recursive: true });
  const delivered: NodeJS.ProcessEnv = { ...bag, [ENV_FILES_KEY]: JSON.stringify(files) };
  for (const [key, value] of oversized) {
    await writeFile(join(dir, key), value, 'utf8');
    delivered[key] = '';
  }
  return delivered;
}

function literalReadRefusal(
  target: EnvDeliveryTarget,
  key: string,
  value: string,
  file: string,
  line: number
): string {
  const name = target.names.get(key);
  const what = name === undefined ? `'${key}'` : `input '${name}' (${key})`;
  const fix =
    name !== undefined && target.source.runtime === 'bun'
      ? `read it with input('${name}') from 'archon:script'`
      : `read the file listed under ${key} in $${ENV_FILES_KEY}`;
  return (
    `Node '${target.nodeId}' (${target.source.label} line ${String(line)}) reads ${what} from ` +
    `the environment, but the value is ${String(Buffer.byteLength(value, 'utf8'))} bytes and ` +
    `Linux refuses an environment string over ${String(LINUX_ENV_STRING_LIMIT)} bytes. ` +
    `The engine delivers it as the file ${file}, listed under ${key} in $${ENV_FILES_KEY}; ` +
    `${fix}.`
  );
}
