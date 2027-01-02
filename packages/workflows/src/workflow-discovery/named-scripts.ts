import { readFile } from 'fs/promises';
import * as archonPaths from '@archon/paths';
import type { ParsedWorkflowLoadError, WorkflowDefinition } from '../schemas';
import { PACK_SHARED_SCRIPTS_PATH, parsePackagedResourceReference } from '../packaged-workflow';
import {
  discoverScriptsForCwd,
  DuplicateScriptNameError,
  resolveNamedScript,
} from '../script-discovery';
import {
  collectExecInputValidationTargets,
  inlineExecInputSource,
  validateExecInputTargets,
  type ExecInputSource,
  type ExecInputValidationTarget,
} from '../exec-input-validation';
import type { DiscoveryContext } from './context';
import type { ScopeFile } from './load-dir';
import { getLog } from './log';
import { gitIgnoredMessage } from './scopes';

interface NamedScriptTargets {
  workflow: WorkflowDefinition;
  targets: readonly ExecInputValidationTarget[];
}

type ScriptReader = (path: string) => Promise<string>;

/**
 * Validate exec inputs that name a script file against that file's text. A file whose
 * script cannot be found, read, or validated is removed from `files` with its error;
 * validation warnings join the file's parse warnings. Returns the source read for each
 * script reference of a file that passed, so include expansion can check an included
 * block's named scripts against what its includer passes.
 */
export async function validateNamedScripts(
  context: DiscoveryContext,
  files: Map<string, ScopeFile>,
  errors: ParsedWorkflowLoadError[]
): Promise<Map<string, ExecInputSource>> {
  const namedScripts = new Map<string, ExecInputSource>();
  const targetsByFile = collectNamedScriptTargets(files);
  if (targetsByFile.size === 0) return namedScripts;

  const discoveryRoot = context.roots.project ?? context.cwd ?? archonPaths.getArchonHome();
  const readScript = cachedScriptReader();
  for (const [filename, entry] of targetsByFile) {
    const outcome = await validateFileScripts(context, discoveryRoot, readScript, entry);
    if ('error' in outcome) {
      errors.push({ filename, ...outcome.error });
      files.delete(filename);
      continue;
    }
    for (const [target, source] of outcome.sources) namedScripts.set(target.slot.value, source);
    const parsed = files.get(filename);
    if (outcome.warnings.length > 0 && parsed !== undefined) {
      files.set(filename, {
        ...parsed,
        parseWarnings: [...parsed.parseWarnings, ...outcome.warnings],
      });
    }
  }
  return namedScripts;
}

function collectNamedScriptTargets(
  files: ReadonlyMap<string, ScopeFile>
): Map<string, NamedScriptTargets> {
  const targetsByFile = new Map<string, NamedScriptTargets>();
  for (const [filename, { workflow }] of files) {
    const targets = collectExecInputValidationTargets(workflow).filter(
      target => inlineExecInputSource(target) === undefined
    );
    if (targets.length > 0) targetsByFile.set(filename, { workflow, targets });
  }
  return targetsByFile;
}

/** Reads each script once per discovery, replaying a failed read's error. */
function cachedScriptReader(): ScriptReader {
  const contents = new Map<string, string>();
  const readErrors = new Map<string, Error>();
  return async path => {
    const cached = contents.get(path);
    if (cached !== undefined || contents.has(path)) return cached ?? '';
    const priorError = readErrors.get(path);
    if (priorError !== undefined) throw priorError;
    try {
      const content = await readFile(path, 'utf-8');
      contents.set(path, content);
      return content;
    } catch (error) {
      const readError = error instanceof Error ? error : new Error(String(error));
      readErrors.set(path, readError);
      throw readError;
    }
  };
}

interface ScriptsError {
  error: Omit<ParsedWorkflowLoadError, 'filename'>;
}

type FileScriptsOutcome =
  | ScriptsError
  | {
      warnings: readonly string[];
      sources: ReadonlyMap<ExecInputValidationTarget, ExecInputSource>;
    };

async function validateFileScripts(
  context: DiscoveryContext,
  discoveryRoot: string,
  readScript: ScriptReader,
  { workflow, targets }: NamedScriptTargets
): Promise<FileScriptsOutcome> {
  let scripts: Awaited<ReturnType<typeof discoverScriptsForCwd>>;
  try {
    scripts = await discoverScriptsForCwd(
      discoveryRoot,
      context.roots,
      new Set(targets.map(target => target.slot.value))
    );
  } catch (error) {
    return discoveryFailed(workflow, error);
  }
  const sources = await readTargetSources(
    context,
    discoveryRoot,
    workflow,
    targets,
    scripts,
    readScript
  );
  if (!(sources instanceof Map)) return sources;

  const validation = validateExecInputTargets(
    workflow,
    targets,
    target => sources.get(target),
    context
  );
  if (validation.errors.length > 0) {
    return {
      error: {
        workflowName: workflow.name,
        error: validation.errors.join(' '),
        errorType: 'validation_error',
      },
    };
  }
  return { warnings: validation.warnings, sources };
}

function discoveryFailed(workflow: WorkflowDefinition, error: unknown): ScriptsError {
  return {
    error: {
      error: `Script discovery failed: ${error instanceof Error ? error.message : String(error)}`,
      workflowName: workflow.name,
      errorType: 'read_error',
      cause: error,
    },
  };
}

async function readTargetSources(
  { roots }: DiscoveryContext,
  discoveryRoot: string,
  workflow: WorkflowDefinition,
  targets: readonly ExecInputValidationTarget[],
  scripts: Awaited<ReturnType<typeof discoverScriptsForCwd>>,
  readScript: ScriptReader
): Promise<Map<ExecInputValidationTarget, ExecInputSource> | ScriptsError> {
  const sources = new Map<ExecInputValidationTarget, ExecInputSource>();
  for (const target of targets) {
    const resolved = resolveNamedScript(scripts, target.slot.value, target.node);
    if (!resolved.ok && resolved.reason === 'runtime_mismatch') {
      // Carries the node and field so `archon validate` reports it there.
      const problem = { nodeId: target.node.id, field: 'script', message: resolved.message };
      return {
        error: {
          workflowName: workflow.name,
          error: resolved.message,
          errorType: 'validation_error',
          problems: [problem],
        },
      };
    }
    if (!resolved.ok) {
      let error: string | undefined;
      try {
        error = await packagedScriptNotFound(target.slot.value, discoveryRoot, roots);
      } catch (lookupError) {
        return discoveryFailed(workflow, lookupError);
      }
      // A flat name not found here is reported by `archon validate` and by the run.
      if (error === undefined) continue;
      return { error: { workflowName: workflow.name, error, errorType: 'validation_error' } };
    }
    const { script } = resolved;
    try {
      sources.set(target, {
        text: await readScript(script.path),
        label: script.path,
        runtime: script.runtime,
      });
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      return {
        error: {
          error: `Script file read error at '${script.path}': ${err.message} (${err.code ?? 'unknown'})`,
          workflowName: workflow.name,
          errorType: 'read_error',
          cause: error,
        },
      };
    }
  }
  return sources;
}

/**
 * Why a pack's script reference resolves to no file, for a `script:` node and a tool alike;
 * undefined for a flat script name.
 */
export async function packagedScriptNotFound(
  reference: string,
  cwd: string,
  roots: DiscoveryContext['roots']
): Promise<string | undefined> {
  const packaged = parsePackagedResourceReference(reference);
  if (packaged === null) return undefined;
  const { pack, workflow: folder } = packaged.owner;
  const missing = `Named script '${packaged.name}' was not found in ${pack}/${folder}/scripts/ or ${pack}/${PACK_SHARED_SCRIPTS_PATH}/.`;
  if (roots.kind !== 'live' || roots.packCopy === undefined) return missing;
  const ignored = await ignoredScriptPath(reference, cwd, roots);
  return ignored !== undefined
    ? gitIgnoredMessage(ignored)
    : `${missing} A script Git ignores counts as missing: a run leaves it out.`;
}

/** The file the folder itself holds for a reference its run copy lacks: Git ignores it. */
async function ignoredScriptPath(
  reference: string,
  cwd: string,
  roots: Extract<DiscoveryContext['roots'], { kind: 'live' }>
): Promise<string | undefined> {
  try {
    const live = await discoverScriptsForCwd(
      cwd,
      { ...roots, packCopy: undefined },
      new Set([reference])
    );
    return live.get(reference)?.path;
  } catch (err) {
    // Two ignored files of one name: the folder cannot resolve it either.
    if (!(err instanceof DuplicateScriptNameError)) throw err;
    getLog().debug({ err, reference }, 'ignored_script_lookup_failed');
    return undefined;
  }
}
