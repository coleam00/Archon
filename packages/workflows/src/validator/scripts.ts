import { execFileAsync } from '@archon/git';
import { BUNDLED_IS_BINARY } from '@archon/paths/bundled-build';
import type { DagNode } from '../schemas';
import { isExecNode } from '../schemas';
import type { ScriptRuntime } from '../script-discovery';
import { discoverScriptsForCwd, resolveNamedScript } from '../script-discovery';
import { isInlineScript } from '../executor-shared';
import type { ResourceValidation } from './context';
import type { ScriptValidationResult, ValidationIssue } from './types';

/** Installation hints per runtime */
const RUNTIME_INSTALL_HINTS: Record<ScriptRuntime, string> = {
  bun: 'Install bun: https://bun.sh — or run: curl -fsSL https://bun.sh/install | bash',
  uv: 'Install uv: https://docs.astral.sh/uv/getting-started/installation/ — or run: curl -LsSf https://astral.sh/uv/install.sh | sh',
};

const runtimeCache = new Map<string, boolean>();

/** Clear the runtime availability cache (exposed for testing). */
export function clearRuntimeCache(): void {
  runtimeCache.clear();
}

/**
 * Check whether a runtime binary (bun or uv) is available on PATH. A compiled Archon runs
 * bun scripts on its own Bun, so `bun` counts as available there.
 * Results are memoized per runtime name to avoid repeated subprocess spawns.
 */
export async function checkRuntimeAvailable(runtime: ScriptRuntime): Promise<boolean> {
  // A compiled Archon runs bun scripts in its own Bun.
  if (runtime === 'bun' && BUNDLED_IS_BINARY) return true;
  const cached = runtimeCache.get(runtime);
  if (cached !== undefined) return cached;
  try {
    await execFileAsync('which', [runtime]);
    runtimeCache.set(runtime, true);
    return true;
  } catch {
    runtimeCache.set(runtime, false);
    return false;
  }
}

/** A script node's named script exists and its runtime is on PATH. */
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
      await discoverScriptsForCwd(validation.sourceRoot, undefined, new Set([script])),
      script,
      node
    );
    if (!resolved.ok && resolved.reason === 'runtime_mismatch') {
      issues.push({ level: 'error', nodeId: node.id, field: 'script', message: resolved.message });
    } else if (!resolved.ok) {
      issues.push({
        level: 'error',
        nodeId: node.id,
        field: 'script',
        message: `Named script '${script}' not found in .archon/scripts/ or ~/.archon/scripts/`,
        hint: `Create .archon/scripts/${script}.${node.runtime === 'uv' ? 'py' : 'ts'} with your script code (or place at ~/.archon/scripts/ to share across repos)`,
      });
    }
  }

  // Runtime availability: warn if binary not on PATH
  const runtimeAvailable = await checkRuntimeAvailable(node.runtime);
  if (!runtimeAvailable) {
    issues.push({
      level: 'warning',
      nodeId: node.id,
      field: 'runtime',
      message: `Runtime '${node.runtime}' is not available on PATH`,
      hint: RUNTIME_INSTALL_HINTS[node.runtime],
    });
  }

  // Warn when deps is specified with bun (bun auto-installs, deps is a no-op)
  if (node.runtime === 'bun' && node.deps && node.deps.length > 0) {
    issues.push({
      level: 'warning',
      nodeId: node.id,
      field: 'deps',
      message: "'deps' is ignored for bun runtime (bun auto-installs packages at runtime)",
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
 * Validate a single named script: file exists and runtime is available.
 */
export async function validateScript(
  scriptName: string,
  cwd: string
): Promise<ScriptValidationResult> {
  const issues: ValidationIssue[] = [];

  // Look up across repo + home scopes (repo wins), asking only for this name as the run
  // does. discoverScriptsForCwd handles both 1-depth subfolders and the precedence.
  const scripts = await discoverScriptsForCwd(cwd, undefined, new Set([scriptName]));
  const entry = scripts.get(scriptName);

  const foundPath = entry?.path ?? null;
  const detectedRuntime = entry?.runtime ?? null;

  if (!foundPath || !detectedRuntime) {
    issues.push({
      level: 'error',
      field: 'file',
      message: `Script '${scriptName}' not found in .archon/scripts/ or ~/.archon/scripts/`,
      hint: `Create .archon/scripts/${scriptName}.ts (bun) or .archon/scripts/${scriptName}.py (uv). Place at ~/.archon/scripts/ to share across repos.`,
    });
    return { scriptName, valid: false, issues };
  }

  // Check runtime availability
  const runtimeAvailable = await checkRuntimeAvailable(detectedRuntime);
  if (!runtimeAvailable) {
    issues.push({
      level: 'warning',
      field: 'runtime',
      message: `Runtime '${detectedRuntime}' is not available on PATH`,
      hint: RUNTIME_INSTALL_HINTS[detectedRuntime],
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
    const { issues } = await validateScript(tool.script, validation.sourceRoot);
    validation.issues.push(
      ...issues.map(issue => ({ ...issue, nodeId: node.id, field: `tools.${name}.script` }))
    );
  }
}
