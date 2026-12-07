import { scriptInvocation } from '../../script-invocation';
import { bashInvocation } from '../../bash-invocation';
import { mkdir } from 'node:fs/promises';
import { resolveBashPath } from '@archon/git';
import { certifyExecOutput } from '../../dag/nodes/exec/exec-output';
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
import { buildExecNodeEnvironment } from '../../exec-environment';
import { currentNodeScratchDir } from '../../workflow-variables';
import type { NodeExecutionMetadata } from '../../schemas/node-execution';
import type { ExecNode } from '../../schemas';
import type { DryRunContext } from '../context';
import type { InvocationListings } from '../../invocation-listings';

export async function prepareCodeExecution(
  ctx: DryRunContext,
  inputEnv: NodeJS.ProcessEnv,
  execution?: NodeExecutionMetadata,
  probe?: InvocationListings & { loopPrevOutput: string | undefined }
): Promise<{ env: NodeJS.ProcessEnv; credentialValues: string[] }> {
  await mkdir(ctx.artifactsDir, { recursive: true });
  await mkdir(ctx.stateDir, { recursive: true });
  const nodeScratchDir = currentNodeScratchDir();
  if (nodeScratchDir !== undefined) await mkdir(nodeScratchDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...ctx.envVars,
    PYTHONDONTWRITEBYTECODE: '1',
    PWD: ctx.execWorkspace,
    OLDPWD: ctx.execWorkspace,
    ...inputEnv,
    ...buildExecNodeEnvironment({
      artifactsDir: ctx.artifactsDir,
      stateDir: ctx.stateDir,
      logDir: ctx.logDir,
      workflowId: 'dry-run',
      baseBranch: 'dry-run-base',
      userMessage: ctx.userMessage,
      loopUserInput: '',
      loopPrevOutput: probe?.loopPrevOutput ?? '',
      rejectionReason: '',
      issueContext: '',
      typedArtifactsFile: probe?.typedArtifactsFile ?? '',
      nodeOutcomesFile: probe?.nodeOutcomesFile ?? '',
      nodeExecution: execution ?? null,
      inputEnvKeys: Object.keys(inputEnv),
    }),
  };
  if (probe && probe.loopPrevOutput === undefined) {
    delete env.LOOP_PREV_OUTPUT;
    const keys = JSON.parse(env.ARCHON_RUN_ENV_KEYS ?? '[]') as string[];
    env.ARCHON_RUN_ENV_KEYS = JSON.stringify(keys.filter(key => key !== 'LOOP_PREV_OUTPUT'));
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
  inputEnv: NodeJS.ProcessEnv,
  execution?: NodeExecutionMetadata
): Promise<ReturnType<typeof certifyExecOutput> | { error: string }> {
  try {
    const { command, args, input } = await resolveCodeInvocation(node, code, ctx);
    const { env } = await prepareCodeExecution(ctx, inputEnv, execution);
    let result: Awaited<ReturnType<typeof runSubprocess>>;
    try {
      result = await runSubprocess({ kind: 'host' }, command, args, {
        input,
        cwd: ctx.execWorkspace,
        timeout: node.timeout ?? 300_000,
        env,
        protectedEnvKeys: ctx.protectedEnvKeys,
        protectedCredentialValues: ctx.protectedCredentialValues,
        retention: { standalone: true },
      });
    } catch (error) {
      return {
        error: codeNodeFailure(node, command, ctx.execWorkspace, error as RawSubprocessRejection),
      };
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
  const label = `${node.runtime === 'sh' ? 'Bash' : 'Script'} node '${node.id}'`;
  if (isSubprocessTimeout(err))
    return `${label} timed out after ${String(node.timeout ?? 300_000)}ms`;
  const spawnFailure = hostSpawnFailure({ kind: 'host' }, err);
  const spawnMessage = formatHostSpawnFailure(spawnFailure, node.runtime, command, label, cwd);
  if (spawnMessage !== undefined) return spawnMessage;
  const { userMessage } = formatSubprocessFailure(err, label);
  return err.signal ? `${userMessage} [signal ${err.signal}]` : userMessage;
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

async function resolveCodeInvocation(
  node: ExecNode,
  code: string,
  ctx: DryRunContext
): Promise<{ command: string; args: string[]; input?: string }> {
  if (node.runtime === 'sh') {
    return { command: resolveBashPath(), ...bashInvocation(code) };
  }
  const resolved = await resolveDryRunScript(node, code, ctx);
  if (resolved === undefined) {
    return scriptInvocation(node.runtime, { kind: 'inline', code }, node.deps, ctx.artifactsDir);
  }
  if (!resolved.ok && resolved.reason === 'runtime_mismatch') throw new Error(resolved.message);
  if (!resolved.ok) throw new Error(`Named script '${code}' was not found`);
  return scriptInvocation(
    resolved.script.runtime,
    { kind: 'file', path: resolved.script.path },
    node.deps,
    ctx.artifactsDir
  );
}
