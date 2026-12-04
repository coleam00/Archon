/**
 * The start-run link: a project's console path with the query the draft card reads to
 * open itself filled. A re-run carries the run's workflow, message, and the declared
 * inputs it was supplied with; a link that starts a new run carries only a message and
 * leaves the workflow to the operator.
 */
import type { Run } from '../primitives/run';

const RERUN = 'rerun';
const WORKFLOW = 'workflow';
const MESSAGE = 'message';
const INPUT_PREFIX = 'input.';

export interface Rerun {
  /** Null when the link leaves the workflow to the operator. */
  workflow: string | null;
  message: string | null;
  inputs: Record<string, string>;
}

export function rerunPath(
  run: Pick<Run, 'workflow' | 'userMessage' | 'suppliedInputs'> & { projectId: string }
): string {
  const params = new URLSearchParams({ [RERUN]: '1', [WORKFLOW]: run.workflow });
  if (run.userMessage !== '') params.set(MESSAGE, run.userMessage);
  for (const [name, value] of Object.entries(run.suppliedInputs ?? {}))
    params.set(`${INPUT_PREFIX}${name}`, value);
  return `/console/p/${run.projectId}?${params.toString()}`;
}

/** Opens the project's draft card with `message` filled and no workflow chosen. */
export function startRunPath(projectId: string, message: string): string {
  const params = new URLSearchParams({ [RERUN]: '1', [MESSAGE]: message });
  return `/console/p/${projectId}?${params.toString()}`;
}

/**
 * The re-run a query asks for, and the query without it, so a reload does not
 * re-trigger it. Null when the query is not a re-run.
 */
export function takeRerun(params: URLSearchParams): { rerun: Rerun; rest: URLSearchParams } | null {
  if (params.get(RERUN) !== '1') return null;
  const rest = new URLSearchParams();
  const inputs: Record<string, string> = {};
  for (const [key, value] of params) {
    if (key.startsWith(INPUT_PREFIX)) inputs[key.slice(INPUT_PREFIX.length)] = value;
    else if (key !== RERUN && key !== WORKFLOW && key !== MESSAGE) rest.append(key, value);
  }
  const workflow = params.get(WORKFLOW);
  return {
    rerun: {
      workflow: workflow === null || workflow === '' ? null : workflow,
      message: params.get(MESSAGE),
      inputs,
    },
    rest,
  };
}
