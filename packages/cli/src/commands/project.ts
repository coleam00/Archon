import { loadConfig } from '@archon/core/config/config-loader';
import { toSafeProjectConfig } from '@archon/core/config';
import type { IWorkflowHostStore } from '@archon/core/workflows/host-store';
import {
  ambiguousProjectNameMessage,
  resolveProjectReference,
} from '@archon/core/services/project-reference';
import { writeJsonLine, writeStderr, writeStdout } from '../utils/stdout';
import type { PlainExit } from '../utils/exit-codes';

const USAGE = 'Usage: archon project config <id|name> [--json]';

export interface ProjectCommandOptions {
  json?: boolean;
}

/**
 * `archon project config <id|name>`, the one project command that is not an operator
 * operation. Listing, registering, renaming, changing and removing a project are, routed from
 * the table.
 */
export async function projectCommand(
  args: string[],
  opts: ProjectCommandOptions
): Promise<PlainExit> {
  const { json } = opts;
  const [subcommand, operand] = args;
  if (subcommand !== 'config' || args.length !== 2 || !operand) return await refuse(USAGE, json);
  const { createCliCommandHost } = await import('../utils/command-host');
  const host = await createCliCommandHost();
  return projectConfigCommand(host.records.codebases, operand, { json });
}

async function refuse(message: string, json?: boolean): Promise<1> {
  if (json) await writeJsonLine({ ok: false, error: message });
  else await writeStderr(`${message}\n`);
  return 1;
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
): Promise<PlainExit> {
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
    ...toSafeProjectConfig(await loadConfig(codebase.default_cwd)),
  };
  if (opts.json) await writeJsonLine(view);
  else await writeStdout(`${Bun.YAML.stringify(view, null, 2)}\n`);
  return 0;
}
