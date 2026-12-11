import { resolve } from 'node:path';
import { projectKeyForCodebase } from '@archon/paths';
import { maskRemoteCredentials } from '@archon/paths/git-remote';
import { loadConfig } from '@archon/core/config/config-loader';
import { toSafeProjectConfig } from '@archon/core/config';
import type { Codebase } from '@archon/core/schemas/codebase';
import type { IWorkflowHostStore, WorkflowHost } from '@archon/core/workflows/host-store';
import {
  ambiguousProjectNameMessage,
  resolveProjectReference,
} from '@archon/core/services/project-reference';
import { writeJsonLine, writeStderr, writeStdout } from '../utils/stdout';

const USAGE =
  'Usage: archon project list|add [path] [--folder] [--base-branch <name>]|config <id|name>' +
  '|set <id|name> --base-branch <name>|--clear-base-branch|remove <id|name> [--force] [--json]';

export interface ProjectCommandOptions {
  json?: boolean;
  /** The invocation directory (`--cwd`, else the process cwd); `add` resolves its path against it. */
  cwd: string;
  folder?: boolean;
  baseBranch?: string;
  clearBaseBranch?: boolean;
  force?: boolean;
}

/** `archon project <args>`: `list`, `add [path]`, `config`, `set` or `remove <id|name>`. */
export async function projectCommand(args: string[], opts: ProjectCommandOptions): Promise<number> {
  const { json } = opts;
  const [subcommand, operand] = args;
  const valid =
    (subcommand === 'list' && args.length === 1) ||
    (subcommand === 'add' && args.length <= 2) ||
    ((subcommand === 'config' || subcommand === 'remove') && args.length === 2 && operand) ||
    (subcommand === 'set' &&
      args.length === 2 &&
      operand &&
      (opts.baseBranch !== undefined) !== (opts.clearBaseBranch === true));
  if (!valid) return await refuse(USAGE, json);
  if (opts.baseBranch !== undefined && !opts.baseBranch.trim())
    return await refuse('Error: --base-branch requires a nonempty branch name.', json);
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  const host = await createCliWorkflowHost();
  if (subcommand === 'list') return projectListCommand(host.records.codebases, { json });
  if (subcommand === 'add')
    return projectAddCommand(host, { ...opts, path: resolve(opts.cwd, operand ?? '.') });
  if (subcommand === 'set')
    return projectSetCommand(host.records.codebases, operand, {
      baseBranch: opts.baseBranch ?? null,
      json,
    });
  if (subcommand === 'remove')
    return projectRemoveCommand(host.records.codebases, operand, { force: opts.force, json });
  return projectConfigCommand(host.records.codebases, operand, { json });
}

async function refuse(message: string, json?: boolean): Promise<1> {
  if (json) await writeJsonLine({ ok: false, error: message });
  else await writeStderr(`${message}\n`);
  return 1;
}

/**
 * `archon project list`: every registered project, install-wide. `key` is the
 * value `workflow attention --project` and `archon state --project` accept.
 * `workflow run --project` and `project config` accept ID or NAME.
 */
export async function projectListCommand(
  codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebases'>,
  opts: { json?: boolean }
): Promise<number> {
  const projects = (await codebases.listCodebases()).map(withKey);
  if (opts.json) {
    await writeJsonLine({ projects });
    return 0;
  }
  if (projects.length === 0) {
    console.log('No projects registered.');
    return 0;
  }
  console.log('ID\tKIND\tNAME\tKEY\tPATH');
  for (const project of projects) {
    console.log(
      `${project.id}\t${project.kind}\t${project.name}\t${project.key}\t${project.default_cwd}`
    );
  }
  return 0;
}

/** A project row as `project list` and `project add` print it. */
function withKey(codebase: Codebase): Codebase & { key: string } {
  return {
    ...codebase,
    repository_url: codebase.repository_url && maskRemoteCredentials(codebase.repository_url),
    key: projectKeyForCodebase(codebase, codebase.default_cwd),
  };
}

/**
 * `archon project add [path]`: register a project before its first run, by the
 * one registration rule the API and chat use. A repository subdirectory registers
 * the repository root; a directory that is not a git checkout needs `--folder`.
 * A repeat changes nothing and exits 0.
 */
export async function projectAddCommand(
  host: WorkflowHost,
  opts: { path: string; json?: boolean; folder?: boolean; baseBranch?: string }
): Promise<number> {
  const { registerLocalProject } = await import('@archon/core/handlers/register-local-project');
  const codebases = host.records.codebases;
  let codebase: Codebase | null;
  let registered: boolean;
  try {
    const registration = await registerLocalProject(codebases, {
      path: opts.path,
      folder: opts.folder,
      baseBranch: opts.baseBranch,
    });
    if (registration.status === 'not_a_repository') {
      // The absolute path keeps the recovery command on the same target from any directory.
      const quoted = `'${opts.path.replaceAll("'", `'\\''`)}'`;
      return await refuse(
        'Error: Not in a git repository.\n' +
          `Register this directory as a folder project: run archon project add ${quoted} --folder.`,
        opts.json
      );
    }
    codebase = await codebases.getCodebase(registration.result.codebaseId);
    registered = !registration.result.alreadyExisted;
  } catch (error) {
    return await refuse(`Error: ${(error as Error).message}`, opts.json);
  }
  if (!codebase)
    return await refuse('Error: The registered project could not be read back.', opts.json);
  const project = withKey(codebase);
  if (opts.json) {
    await writeJsonLine({ project, registered });
    return 0;
  }
  console.log(
    registered
      ? `Registered project ${project.name}.`
      : `Project ${project.name} is already registered; nothing changed.`
  );
  console.log(`ID:   ${project.id}`);
  console.log(`Kind: ${project.kind}`);
  console.log(`Key:  ${project.key}`);
  console.log(`Path: ${project.default_cwd}`);
  return 0;
}

/**
 * `archon project config <id|name>`: one registered project's merged config, its
 * own `.archon/config.yaml` included: the view `GET /api/codebases/{id}/config`
 * serves, plus a `project` field naming the match. Env values are never printed,
 * only their keys. Writes no config file, not even a missing global config; like
 * every CLI command it opens the project store, which a fresh install creates.
 */
export async function projectConfigCommand(
  codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebaseClaims' | 'getCodebase'>,
  selector: string,
  opts: { json?: boolean }
): Promise<number> {
  const codebase = await resolveRegisteredProject(codebases, selector, opts.json);
  if (codebase === 1) return 1;
  const view = {
    project: { id: codebase.id, name: codebase.name },
    ...toSafeProjectConfig(await loadConfig(codebase.default_cwd, { readOnly: true })),
  };
  if (opts.json) await writeJsonLine(view);
  else await writeStdout(`${Bun.YAML.stringify(view, null, 2)}\n`);
  return 0;
}

/**
 * The registered project `selector` (ID or name) names, by the install-wide rule
 * `resolveProjectReference` owns, or 1 after printing why there is none.
 */
async function resolveRegisteredProject(
  codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebaseClaims' | 'getCodebase'>,
  selector: string,
  json?: boolean
): Promise<Codebase | 1> {
  let claims: Awaited<ReturnType<typeof codebases.listCodebaseClaims>>;
  try {
    claims = await codebases.listCodebaseClaims();
  } catch (error) {
    return await refuse(`Error: ${(error as Error).message}`, json);
  }
  const reference = resolveProjectReference(claims, selector);
  if (reference.kind === 'ambiguous')
    return await refuse(
      `Error: ${ambiguousProjectNameMessage(selector, reference.candidates)}`,
      json
    );
  const codebase =
    reference.kind === 'found' ? await codebases.getCodebase(reference.project.id) : null;
  if (!codebase) {
    return await refuse(
      `Error: Project '${selector}' is not registered. Use archon project list to find one.`,
      json
    );
  }
  return codebase;
}

/**
 * `archon project set <id|name> --base-branch <name>|--clear-base-branch`: change the branch a
 * registered project's worktrees start from, by the operation `PATCH /api/codebases/{id}`
 * uses. Clearing follows the remote's default branch.
 */
export async function projectSetCommand(
  codebases: Pick<
    IWorkflowHostStore['codebases'],
    'listCodebaseClaims' | 'getCodebase' | 'updateCodebase'
  >,
  selector: string,
  opts: { baseBranch: string | null; json?: boolean }
): Promise<number> {
  const codebase = await resolveRegisteredProject(codebases, selector, opts.json);
  if (codebase === 1) return 1;
  const { setProjectBaseBranch } = await import('@archon/core/operations/project-base-branch');
  let updated: Codebase;
  try {
    updated = await setProjectBaseBranch(codebases, codebase, opts.baseBranch);
  } catch (error) {
    return await refuse(`Error: ${(error as Error).message}`, opts.json);
  }
  if (opts.json) {
    await writeJsonLine({ project: withKey(updated) });
    return 0;
  }
  console.log(
    updated.default_branch === null
      ? `Project ${updated.name} follows its remote's default branch.`
      : `Project ${updated.name} base branch: ${updated.default_branch}`
  );
  return 0;
}

/**
 * `archon project remove <id|name> [--force]`: remove a project by the operation
 * `DELETE /api/codebases/{id}` uses, with the same refusals; `--force` is its `force=true`.
 * A refusal exits 1 and, with `--json`, names its kind in `refusal`.
 */
export async function projectRemoveCommand(
  codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebaseClaims' | 'getCodebase'>,
  selector: string,
  opts: { force?: boolean; json?: boolean }
): Promise<number> {
  const codebase = await resolveRegisteredProject(codebases, selector, opts.json);
  if (codebase === 1) return 1;
  const { deleteProject, projectRemovalRefusalOf } = await import(
    '@archon/core/operations/project-delete'
  );
  try {
    await deleteProject(codebase, { force: opts.force === true });
  } catch (error) {
    const refusal = projectRemovalRefusalOf(error);
    if (!refusal) throw error;
    if (opts.json)
      await writeJsonLine({ ok: false, error: refusal.message, refusal: refusal.kind });
    else await writeStderr(`Error: ${refusal.message}\n`);
    return 1;
  }
  if (opts.json) await writeJsonLine({ removed: { id: codebase.id, name: codebase.name } });
  else console.log(`Removed project ${codebase.name}.`);
  return 0;
}
