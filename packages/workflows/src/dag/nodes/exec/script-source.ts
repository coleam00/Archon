/**
 * Which file and command a step's resolved text stands for. A bash body and an inline script
 * are their own source; a single name is looked up among the workflow's named scripts.
 */
import { readFile } from 'node:fs/promises';
import { isInlineScript } from '../../../executor-shared';
import type { ExecInputSource } from '../../../exec-input-validation';
import type { ExecNode } from '../../../schemas';
import {
  discoverScriptsForCwd,
  resolveNamedScript,
  type ScriptDefinition,
} from '../../../script-discovery';
import { MissingCliCommandError, scriptInvocation } from '../../../script-invocation';
import {
  capturedSourceReadGuard,
  assertCapturedFilesPresent,
  isSourceReadFailure,
} from '../../../workflow-source';
import { getLog } from '../../log';
import { assertNodeSourceReadable, RunSourceUnreadableError } from '../../node-source';
import type { ExecSite } from './exec-attempt';

/** A step's resolved text and, when it names a script, what was found under that name. */
export interface ExecSource {
  text: string;
  /** The authored body env delivery scans for literal reads: the node's own, or the named script's. */
  body: ExecInputSource;
  verifiedScriptFiles?: ReadonlySet<string>;
  /** The discovered scripts, or why discovery failed; absent when the text is the code. */
  namedScripts?: Map<string, ScriptDefinition> | Error;
}

/**
 * Resolve a step's text before its attempt is recorded. A named source is checked outside the
 * deterministic retry classifier, so an integrity failure cannot consume retries. A discovery
 * failure is returned, not thrown, and settles the node as a config failure once its
 * execution has started.
 */
export async function captureExecSource(
  site: Pick<ExecSite, 'cwd' | 'workflowSourceRoots' | 'stepName'>,
  node: ExecNode,
  text: string
): Promise<ExecSource> {
  const { stepName, workflowSourceRoots } = site;
  const authored = {
    text: node.script,
    label: node.runtime === 'sh' ? 'bash' : 'script',
    runtime: node.runtime,
  };
  if (node.runtime === 'sh' || isInlineScript(text)) return { text, body: authored };
  let namedBody: ExecInputSource | undefined;
  const verifiedScriptFiles = await assertNodeSourceReadable(workflowSourceRoots, stepName);
  const namedScripts = await discoverScriptsForCwd(
    site.cwd,
    workflowSourceRoots,
    new Set([text]),
    capturedSourceReadGuard(verifiedScriptFiles)
  )
    .then(async scripts => {
      await assertCapturedFilesPresent(verifiedScriptFiles);
      const selected = scripts.get(text);
      if (selected) {
        const body = await readFile(selected.path, 'utf8');
        namedBody = { text: body, label: selected.path, runtime: selected.runtime };
      }
      return scripts;
    })
    .catch(error => {
      if (isSourceReadFailure(error, verifiedScriptFiles))
        throw new RunSourceUnreadableError(stepName, error);
      return error instanceof Error ? error : new Error(String(error));
    });
  // A name without a file never reaches env delivery: resolution refuses the node first.
  return { text, body: namedBody ?? authored, verifiedScriptFiles, namedScripts };
}

type ScriptInvocation = ReturnType<typeof scriptInvocation>;
type ScriptSite = Pick<ExecSite, 'cwd' | 'artifactsDir' | 'execContext'>;

/**
 * Named scripts are looked up across repo and home scopes.
 * Precedence: <cwd>/.archon/scripts/ > ~/.archon/scripts/ (repo wins).
 * A script node's file must match its declared runtime. An agent tool declares none, so
 * its file's extension alone decides how it runs.
 */
export function resolveScriptInvocation(
  site: ScriptSite,
  node: ExecNode,
  { text, namedScripts }: ExecSource,
  caller: 'node' | 'tool'
): ScriptInvocation | { errorMsg: string } {
  if (namedScripts === undefined) {
    const runtime = node.runtime === 'bun' ? 'bun' : 'uv';
    return invoke(node, runtime, { kind: 'inline', code: text }, site);
  }
  if (namedScripts instanceof Error) {
    const err = namedScripts;
    getLog().error({ err, nodeId: node.id, cwd: site.cwd }, 'script_discovery_failed');
    return {
      errorMsg: `Script node '${node.id}': failed to discover scripts — ${err.message}`,
    };
  }
  const resolved = resolveNamedScript(namedScripts, text, caller === 'node' ? node : undefined);
  if (!resolved.ok && resolved.reason === 'runtime_mismatch') return { errorMsg: resolved.message };
  if (!resolved.ok) {
    // Not the name: an upstream output can supply it. The node's failure says it, masked.
    getLog().error({ nodeId: node.id }, 'script_not_found');
    return {
      errorMsg: `Script node '${node.id}': named script '${text}' not found in .archon/scripts/ or ~/.archon/scripts/`,
    };
  }
  return invoke(node, resolved.script.runtime, { kind: 'file', path: resolved.script.path }, site);
}

/** The command for a script, or the config failure that says why it cannot start. */
function invoke(
  node: ExecNode,
  runtime: Parameters<typeof scriptInvocation>[0],
  source: Parameters<typeof scriptInvocation>[1],
  site: ScriptSite
): ScriptInvocation | { errorMsg: string } {
  try {
    return scriptInvocation(runtime, source, node.deps, site.artifactsDir, site.execContext.kind);
  } catch (error) {
    if (!(error instanceof MissingCliCommandError)) throw error;
    return { errorMsg: `Script node '${node.id}': ${error.message}` };
  }
}

/**
 * After dispatch, a rejection may follow user side effects; source recovery must not
 * replace that outcome. Recheck while execution is still known not to have started.
 */
export async function recheckNamedScriptSource(
  { text, verifiedScriptFiles, namedScripts }: ExecSource,
  stepName: string
): Promise<void> {
  const selected = namedScripts instanceof Map ? namedScripts.get(text) : undefined;
  if (!selected) return;
  try {
    await Promise.all([...(verifiedScriptFiles ?? [selected.path])].map(path => readFile(path)));
  } catch (error) {
    if (isSourceReadFailure(error, verifiedScriptFiles))
      throw new RunSourceUnreadableError(stepName, error);
    throw error;
  }
}
