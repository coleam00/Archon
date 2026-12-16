import { projectKeyForCodebase } from '@archon/paths';
import { maskRemoteCredentials } from '@archon/paths/git-remote';
import { loadConfig } from '@archon/core/config/config-loader';
import { toSafeProjectConfig } from '@archon/core/config';
import type { Codebase } from '@archon/core/schemas/codebase';
import type { IWorkflowHostStore } from '@archon/core/workflows/host-store';
import {
  ambiguousProjectNameMessage,
  resolveProjectReference,
} from '@archon/core/services/project-reference';
import { writeJsonLine, writeStderr, writeStdout } from '../utils/stdout';

const USAGE = 'Usage: archon project list|config <id|name> [--json]';

export interface ProjectCommandOptions {
  json?: boolean;
}

/**
 * `archon project <args>`: the reads `list` and `config <id|name>`. Registering, renaming,
 * changing and removing a project are operator operations, routed from the table.
 */
export async function projectCommand(args: string[], opts: ProjectCommandOptions): Promise<number> {
  const { json } = opts;
  const [subcommand, operand] = args;
  const valid =
    (subcommand === 'list' && args.length === 1) ||
    (subcommand === 'config' && args.length === 2 && operand);
  if (!valid) return await refuse(USAGE, json);
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  const host = await createCliWorkflowHost();
  if (subcommand === 'list') return projectListCommand(host.records.codebases, { json });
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

/** A project row as `project list` prints it. */
function withKey(codebase: Codebase): Codebase & { key: string } {
  return {
    ...codebase,
    repository_url: codebase.repository_url && maskRemoteCredentials(codebase.repository_url),
    key: projectKeyForCodebase(codebase, codebase.default_cwd),
  };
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
  let claims: Awaited<ReturnType<typeof codebases.listCodebaseClaims>>;
  try {
    claims = await codebases.listCodebaseClaims();
  } catch (error) {
    return await refuse(`Error: ${(error as Error).message}`, opts.json);
  }
  const reference = resolveProjectReference(claims, selector);
  if (reference.kind === 'ambiguous')
    return await refuse(
      `Error: ${ambiguousProjectNameMessage(selector, reference.candidates)}`,
      opts.json
    );
  const codebase =
    reference.kind === 'found' ? await codebases.getCodebase(reference.project.id) : null;
  if (!codebase) {
    return await refuse(
      `Error: Project '${selector}' is not registered. Use archon project list to find one.`,
      opts.json
    );
  }
  const view = {
    project: { id: codebase.id, name: codebase.name },
    ...toSafeProjectConfig(await loadConfig(codebase.default_cwd, { readOnly: true })),
  };
  if (opts.json) await writeJsonLine(view);
  else await writeStdout(`${Bun.YAML.stringify(view, null, 2)}\n`);
  return 0;
}
