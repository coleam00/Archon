import type { components } from '../../../lib/api.generated';
import { requestJson } from '../lib/http';
import { toProject, type Project } from '../primitives/project';

export async function listProjects(): Promise<Project[]> {
  const raw = await requestJson('/api/codebases', 'get');
  return raw.map(toProject);
}

export async function getProject(id: string): Promise<Project> {
  const raw = await requestJson('/api/codebases/{id}', 'get', { params: { id } });
  return toProject(raw);
}

/** The project registration answered with: its id, name, kind, key and checkout path. */
export type AddedProject = components['schemas']['ProjectAddResult']['project'];

async function addProject(body: components['schemas']['ProjectAddInput']): Promise<AddedProject> {
  return (await requestJson('/api/project/add', 'post', { body })).project;
}

export function addProjectByUrl(
  url: string,
  baseBranch: string | null = null
): Promise<AddedProject> {
  return addProject({ url, ...(baseBranch === null ? {} : { baseBranch }) });
}

export function addProjectByPath(
  path: string,
  baseBranch: string | null = null,
  folder = false
): Promise<AddedProject> {
  return addProject({
    path,
    ...(folder ? { folder: true } : {}),
    ...(baseBranch === null ? {} : { baseBranch }),
  });
}

export async function renameProject(id: string, name: string): Promise<void> {
  await requestJson('/api/project/rename', 'post', {
    body: { project: id, name } satisfies components['schemas']['ProjectRenameInput'],
  });
}

export async function removeProject(id: string): Promise<void> {
  await requestJson('/api/project/remove', 'post', {
    body: { project: id } satisfies components['schemas']['ProjectRemoveInput'],
  });
}

export type BaseBranchInspection = components['schemas']['InspectBaseBranchResponse'];
export async function inspectProjectBaseBranch(
  source: components['schemas']['InspectBaseBranchBody']
): Promise<BaseBranchInspection> {
  return requestJson('/api/codebases/base-branch', 'post', { body: source });
}
