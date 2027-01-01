import { scriptInvocation } from '../../script-invocation';
import { bashInvocation } from '../../bash-invocation';
import { mkdir, readFile } from 'node:fs/promises';
import { resolveBashPath } from '@archon/git';
import { certifyExecOutput, execNodeLabel } from '../../dag/nodes/exec/exec-output';
import {
  discoverScriptsForCwd,
  resolveNamedScript,
  type NamedScriptResolution,
} from '../../script-discovery';
import {
  formatHostSpawnFailure,
  formatSubprocessFailure,
  isInlineScript,
} from '../../executor-shared';
import {
  hostSpawnFailure,
  isSubprocessTimeout,
  runSubprocess,
  subprocessCredentialValues,
  type RawSubprocessRejection,
} from '../../subprocess';
import { assertWorkflowSourceIntegrity } from '../../workflow-source';
import {
  buildExecNodeEnvironment,
  hostCliEnvironment,
  SCRIPT_NODE_ENVIRONMENT,
} from '../../exec-environment';
import { deliverNodeEnvironment } from '../../env-delivery';
import type { ExecInputSource } from '../../exec-input-validation';
import type { NodeInputEnvironment } from '../../dag/references';
import { currentNodeScratchDir } from '../../workflow-variables';
import type { NodeExecutionMetadata } from '../../schemas/node-execution';
import type { ExecNode } from '../../schemas';
import { DRY_RUN_ID, type DryRunContext } from '../context';
import type { InvocationListings } from '../../invocation-listings';

/**
 * The env a dry-run code execution runs with. Its engine-built part goes through the run's
 * own {@link deliverNodeEnvironment}, so a dry run delivers and refuses large values
 * exactly as the run does, and `archon` in it reaches this engine and home as in a run.
 */
export async function prepareCodeExecution(
  ctx: DryRunContext,
  inputs: NodeInputEnvironment,
  target: { nodeId: string; source: ExecInputSource },
  /** `loopPrevOutput: undefined` leaves the variable out: a probe whose previous output is a placeholder. */
  delivered: InvocationListings & { loopPrevOutput: string | undefined },
  execution?: NodeExecutionMetadata
): Promise<{ env: NodeJS.ProcessEnv; credentialValues: string[] }> {
  await mkdir(ctx.artifactsDir, { recursive: true });
  await mkdir(ctx.stateDir, { recursive: true });
  await ctx.store.open();
  const nodeScratchDir = currentNodeScratchDir();
  if (nodeScratchDir !== undefined) await mkdir(nodeScratchDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...ctx.envVars,
    ...SCRIPT_NODE_ENVIRONMENT,
    PWD: ctx.execWorkspace,
    OLDPWD: ctx.execWorkspace,
    ...(await deliverNodeEnvironment(
      {
        ...inputs.env,
        ...buildExecNodeEnvironment({
          artifactsDir: ctx.artifactsDir,
          stateDir: ctx.stateDir,
          logDir: ctx.logDir,
          workflowId: DRY_RUN_ID,
          baseBranch: 'dry-run-base',
          userMessage: ctx.userMessage,
          loopPrevOutput: delivered.loopPrevOutput ?? '',
          typedArtifactsFile: delivered.typedArtifactsFile,
          nodeOutcomesFile: delivered.nodeOutcomesFile,
          nodeExecution:
            execution === undefined
              ? null
              : { ...execution, simulation: { storeRoot: ctx.store.root } },
          inputEnvKeys: Object.keys(inputs.env),
        }),
      },
      {
        ...target,
        names: inputs.names,
        declaration: ctx.inputs.declaration,
        scratchDir: nodeScratchDir,
      }
    )),
    ...hostCliEnvironment({ kind: 'host' }, ctx.envVars ?? {}),
  };
  if (delivered.loopPrevOutput === undefined) {
    delete env.LOOP_PREV_OUTPUT;
    const keys = JSON.parse(env.ARCHON_RUN_ENV_KEYS ?? '[]') as string[];
    env.ARCHON_RUN_ENV_KEYS = JSON.stringify(keys.filter(key => key !== 'LOOP_PREV_OUTPUT'));
    const { LOOP_PREV_OUTPUT: _absent, ...files } = JSON.parse(
      env.ARCHON_ENV_FILES ?? '{}'
    ) as Record<string, string>;
    env.ARCHON_ENV_FILES = JSON.stringify(files);
  }
  return {
    env,
    credentialValues: subprocessCredentialValues(
      { kind: 'host' },
      {
        env,
        protectedEnvKeys: ctx.protectedEnvKeys,
        protectedCredentialValues: ctx.protectedCredentialValues,
      }
    ),
  };
}

export async function executeCodeNode(
  node: ExecNode,
  code: string,
  ctx: DryRunContext,
  /** The executor's own `INPUTS_<UPPER_SNAKE>` bag: run, composed and node-local inputs. */
  inputs: NodeInputEnvironment,
  listings: InvocationListings,
  execution?: NodeExecutionMetadata
): Promise<ReturnType<typeof certifyExecOutput> | { error: string } | { timeoutSkipped: true }> {
  try {
    const { command, args, input, source } = await resolveCodeInvocation(node, code, ctx);
    const { env } = await prepareCodeExecution(
      ctx,
      inputs,
      { nodeId: node.id, source },
      { ...listings, loopPrevOutput: '' },
      execution
    );
    let result: Awaited<ReturnType<typeof runSubprocess>>;
    try {
      result = await runSubprocess({ kind: 'host' }, command, args, {
        input,
        cwd: ctx.execWorkspace,
        timeout: node.timeout,
        endTreeOnTimeout: true,
        env,
        protectedEnvKeys: ctx.protectedEnvKeys,
        protectedCredentialValues: ctx.protectedCredentialValues,
        retention: { standalone: true },
      });
    } catch (error) {
      const err = error as RawSubprocessRejection;
      if (node.on_timeout === 'skip' && isSubprocessTimeout(err)) return { timeoutSkipped: true };
      return { error: codeNodeFailure(node, command, ctx.execWorkspace, err) };
    }
    // The real run's gate, so a fixture cannot pass a node whose stdout the engine would reject.
    return certifyExecOutput(node, result.stdout.replace(/\n$/, ''), result.credentialValues);
  } catch (error) {
    return { error: (error as Error).message };
  }
}

function codeNodeFailure(
  node: ExecNode,
  command: string,
  cwd: string,
  err: RawSubprocessRejection
): string {
  const label = execNodeLabel(node);
  if (isSubprocessTimeout(err)) return `${label} timed out after ${String(node.timeout)}ms`;
  if (err.treeSurvived) return `${label} failed: ${err.message}`;
  const spawnFailure = hostSpawnFailure({ kind: 'host' }, err);
  const spawnMessage = formatHostSpawnFailure(spawnFailure, node.runtime, command, label, cwd);
  if (spawnMessage !== undefined) return spawnMessage;
  return formatSubprocessFailure(err, label, command).userMessage;
}

/** A script node's named script, resolved as the run resolves it; undefined for inline code. */
async function resolveDryRunScript(
  node: ExecNode,
  code: string,
  ctx: DryRunContext
): Promise<NamedScriptResolution | undefined> {
  if (node.runtime === 'sh' || isInlineScript(code)) return undefined;
  await assertWorkflowSourceIntegrity(ctx.sourceRoots);
  // Discover only the selected name, as the executor does, so an unrelated duplicate
  // cannot fail a node the real run would accept.
  const scripts = await discoverScriptsForCwd(ctx.cwd, ctx.sourceRoots, new Set([code]));
  return resolveNamedScript(scripts, code, node);
}

/**
 * The run's refusal of a named script whose file disagrees with the node's `runtime:`,
 * checked without launching anything so a stubbed node is refused as the run would be.
 */
export async function scriptRuntimeMismatch(
  node: ExecNode,
  code: string,
  ctx: DryRunContext
): Promise<string | undefined> {
  const resolved = await resolveDryRunScript(node, code, ctx);
  return resolved?.ok === false && resolved.reason === 'runtime_mismatch'
    ? resolved.message
    : undefined;
}

/** The command to run, and the authored body env delivery scans, as in the run. */
async function resolveCodeInvocation(
  node: ExecNode,
  code: string,
  ctx: DryRunContext
): Promise<{ command: string; args: string[]; input?: string; source: ExecInputSource }> {
  if (node.runtime === 'sh') {
    const source = { text: node.script, label: 'bash', runtime: node.runtime };
    return { command: resolveBashPath(), ...bashInvocation(code), source };
  }
  const resolved = await resolveDryRunScript(node, code, ctx);
  if (resolved === undefined) {
    const source = { text: node.script, label: 'script', runtime: node.runtime };
    return {
      ...scriptInvocation(node.runtime, { kind: 'inline', code }, node.deps, ctx.artifactsDir),
      source,
    };
  }
  if (!resolved.ok && resolved.reason === 'runtime_mismatch') throw new Error(resolved.message);
  if (!resolved.ok) throw new Error(`Named script '${code}' was not found`);
  const { path, runtime } = resolved.script;
  return {
    ...scriptInvocation(runtime, { kind: 'file', path }, node.deps, ctx.artifactsDir),
    source: { text: await readFile(path, 'utf8'), label: path, runtime },
  };
}
