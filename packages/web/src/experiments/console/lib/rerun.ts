/**
 * Draft-start links: rerun a run, adopt one with a decision note, or start a fresh
 * draft with only a message. Each link carries only the state its kind of start owns.
 */
import { projectPath, type Run } from '../primitives/run';

const RERUN = 'rerun';
const WORKFLOW = 'workflow';
const MESSAGE = 'message';
const ADOPT = 'adopt';
const INPUT_PREFIX = 'input.';

export interface Rerun {
  /** Null when the link leaves the workflow to the operator. */
  workflow: string | null;
  message: string | null;
  inputs: Record<string, string>;
  adoptRunId?: string;
}

export function rerunPath(
  run: Pick<Run, 'workflow' | 'userMessage' | 'suppliedInputs'> & { projectId: string }
): string {
  const params = new URLSearchParams({ [RERUN]: '1', [WORKFLOW]: run.workflow });
  if (run.userMessage !== '') params.set(MESSAGE, run.userMessage);
  for (const [name, value] of Object.entries(run.suppliedInputs ?? {}))
    params.set(`${INPUT_PREFIX}${name}`, value);
  return `${projectPath(run.projectId)}?${params.toString()}`;
}

export function continuePath(
  run: Pick<Run, 'id' | 'workflow' | 'suppliedInputs'> & { projectId: string }
): string {
  const params = new URLSearchParams({
    [RERUN]: '1',
    [ADOPT]: run.id,
    [WORKFLOW]: run.workflow,
  });
  for (const [name, value] of Object.entries(run.suppliedInputs ?? {}))
    params.set(`${INPUT_PREFIX}${name}`, value);
  return `${projectPath(run.projectId)}?${params.toString()}`;
}

/** Opens the project's draft card with `message` filled and no workflow chosen. */
export function startRunPath(projectId: string, message: string): string {
  const params = new URLSearchParams({ [RERUN]: '1', [MESSAGE]: message });
  return `${projectPath(projectId)}?${params.toString()}`;
}

/**
 * The re-run or continuation a query asks for, and the query without it, so a reload
 * does not re-trigger it. Null when the query is not a re-run.
 */
export function takeRerun(params: URLSearchParams): { rerun: Rerun; rest: URLSearchParams } | null {
  if (params.get(RERUN) !== '1') return null;
  const rest = new URLSearchParams();
  const inputs: Record<string, string> = {};
  for (const [key, value] of params) {
    if (key.startsWith(INPUT_PREFIX)) inputs[key.slice(INPUT_PREFIX.length)] = value;
    else if (key !== RERUN && key !== WORKFLOW && key !== MESSAGE && key !== ADOPT)
      rest.append(key, value);
  }
  const adopt = params.get(ADOPT);
  const workflow = params.get(WORKFLOW);
  return {
    rerun: {
      workflow: workflow === null || workflow === '' ? null : workflow,
      message: params.get(MESSAGE),
      inputs,
      ...(adopt ? { adoptRunId: adopt } : {}),
    },
    rest,
  };
}
