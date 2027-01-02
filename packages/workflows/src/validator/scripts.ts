import type { DagNode } from '../schemas';
import { isExecNode } from '../schemas';
import {
  SCRIPT_RUNTIME_INSTALL_HINTS,
  type ScriptRuntime,
  type ScriptRuntimeHost,
  scriptRuntimeOnHostPath,
} from '../script-runtime';
import { discoverScriptsForCwd, resolveNamedScript } from '../script-discovery';
import { isInlineScript } from '../executor-shared';
import type { LiveWorkflowSourceRoots } from '../workflow-source';
import { packagedScriptNotFound } from '../workflow-discovery/named-scripts';
import type { ResourceValidation } from './context';
import { reportMissing } from './missing';
import type { ScriptValidationResult, ValidationIssue } from './types';

/** A script node's named script exists and its runtime is found for a host run. */
export async function validateScriptNode(
  validation: ResourceValidation,
  node: DagNode
): Promise<void> {
  await validateToolScripts(validation, node);
  if (!isExecNode(node) || node.runtime === 'sh') return;
  const { issues } = validation;
  const script = node.script;

  // Named script: resolved as the loader and the run resolve it (repo > home, one
  // subfolder level, only the selected name), so a missing file or a runtime its file
  // disagrees with is an error, and a duplicate name the node does not use is not.
  if (!isInlineScript(script)) {
    const resolved = resolveNamedScript(
      await discoverScriptsForCwd(validation.cwd, validation.sourceRoots, new Set([script])),
      script,
      node
    );
    if (!resolved.ok && resolved.reason === 'runtime_mismatch') {
      issues.push({ level: 'error', nodeId: node.id, field: 'script', message: resolved.message });
    } else if (!resolved.ok) {
      reportMissing(validation, script, {
        nodeId: node.id,
        field: 'script',
        message: `Named script '${script}' not found in .archon/scripts/ or ~/.archon/scripts/`,
        hint: `Create .archon/scripts/${script}.${node.runtime === 'uv' ? 'py' : 'ts'} with your script code (or place at ~/.archon/scripts/ to share across repos)`,
      });
    }
  }

  if (!scriptRuntimeOnHostPath(node.runtime, runtimeHost(validation))) {
    issues.push({
      level: 'warning',
      nodeId: node.id,
      field: 'runtime',
      message: `Runtime '${node.runtime}' is not available on PATH`,
      hint: SCRIPT_RUNTIME_INSTALL_HINTS[node.runtime],
    });
  }

  // Warn when deps is specified with bun (source and container runs auto-install imported packages; deps is a no-op)
  if (node.runtime === 'bun' && node.deps && node.deps.length > 0) {
    issues.push({
      level: 'warning',
      nodeId: node.id,
      field: 'deps',
      message:
        "'deps' is ignored for bun runtime (a source or container run auto-installs imported packages; a compiled Archon needs them installed in the project)",
      hint: 'Remove deps or switch to runtime: uv if you need explicit dependency management',
    });
  }
}

/**
 * Discover all shared and packaged script names.
 * Returns a list of { name, path, runtime } entries. Repo-scoped shared
 * scripts override same-named home entries; packaged names retain ownership.
 * Filesystem failures propagate so validation cannot report a false success.
 */
export async function discoverAvailableScripts(
  cwd: string
): Promise<{ name: string; path: string; runtime: ScriptRuntime }[]> {
  const scripts = await discoverScriptsForCwd(cwd);
  return [...scripts.values()].map(s => ({ name: s.name, path: s.path, runtime: s.runtime }));
}

/**
 * Validate a single named script, read from `roots`: the file exists and its runtime is found
 * for a run on `host` (its working directory and the project's `env:`).
 */
export async function validateScript(
  scriptName: string,
  roots: LiveWorkflowSourceRoots,
  host: ScriptRuntimeHost
): Promise<ScriptValidationResult> {
  const issues: ValidationIssue[] = [];

  // Look up across repo + home scopes (repo wins), asking only for this name as the run
  // does. discoverScriptsForCwd handles both 1-depth subfolders and the precedence.
  const scripts = await discoverScriptsForCwd(host.cwd, roots, new Set([scriptName]));
  const entry = scripts.get(scriptName);

  const foundPath = entry?.path ?? null;
  const detectedRuntime = entry?.runtime ?? null;

  if (!foundPath || !detectedRuntime) {
    const packaged = await packagedScriptNotFound(scriptName, host.cwd, roots);
    issues.push({
      level: 'error',
      field: 'file',
      ...(packaged !== undefined
        ? { message: packaged }
        : {
            message: `Script '${scriptName}' not found in .archon/scripts/ or ~/.archon/scripts/`,
            hint: `Create .archon/scripts/${scriptName}.ts (bun) or .archon/scripts/${scriptName}.py (uv). Place at ~/.archon/scripts/ to share across repos.`,
          }),
    });
    return { scriptName, valid: false, issues };
  }

  if (!scriptRuntimeOnHostPath(detectedRuntime, host)) {
    issues.push({
      level: 'warning',
      field: 'runtime',
      message: `Runtime '${detectedRuntime}' is not available on PATH`,
      hint: SCRIPT_RUNTIME_INSTALL_HINTS[detectedRuntime],
    });
  }

  return {
    scriptName,
    valid: issues.filter(i => i.level === 'error').length === 0,
    issues,
  };
}

/** Each tool an agent node declares names a script that exists. */
async function validateToolScripts(validation: ResourceValidation, node: DagNode): Promise<void> {
  if (node.kind !== 'agent') return;
  for (const [name, tool] of Object.entries(node.tools ?? {})) {
    const { issues } = await validateScript(
      tool.script,
      validation.sourceRoots,
      runtimeHost(validation)
    );
    for (const issue of issues) {
      const { level, ...located } = { ...issue, nodeId: node.id, field: `tools.${name}.script` };
      if (issue.field === 'file') reportMissing(validation, tool.script, located);
      else validation.issues.push({ level, ...located });
    }
  }
}

/** The host a run of the validated workflow looks its runtimes up from. */
function runtimeHost(validation: ResourceValidation): ScriptRuntimeHost {
  return { cwd: validation.cwd, envVars: validation.config?.env };
}
