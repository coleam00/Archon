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

/** The registration's whole answer, with why its base branch was not checked when it was not. */
export type ProjectRegistration = components['schemas']['ProjectAddResult'];

async function addProject(
  body: components['schemas']['ProjectAddInput']
): Promise<ProjectRegistration> {
  return requestJson('/api/project/add', 'post', { body });
}

export function addProjectByUrl(
  url: string,
  baseBranch: string | null = null
): Promise<ProjectRegistration> {
  return addProject({ url, ...(baseBranch === null ? {} : { baseBranch }) });
}

export function addProjectByPath(
  path: string,
  baseBranch: string | null = null,
  folder = false
): Promise<ProjectRegistration> {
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

export type ProjectConfig = components['schemas']['ProjectConfigResponse'];
export async function getProjectConfig(id: string): Promise<ProjectConfig> {
  return requestJson('/api/codebases/{id}/config', 'get', { params: { id } });
}

/** Pin the project's base branch, or with null let it follow the remote's default branch. */
export async function setProjectBaseBranch(
  id: string,
  branch: string | null
): Promise<components['schemas']['ProjectSetResult']> {
  return requestJson('/api/project/set', 'post', {
    body:
      branch === null
        ? { project: id, clearBaseBranch: true }
        : { project: id, baseBranch: branch },
  });
}

/** What removing a project answered with: the project, and what of it stays on disk. */
export type RemovedProject = components['schemas']['ProjectRemoveResult'];

export async function removeProject(id: string): Promise<RemovedProject> {
  return requestJson('/api/project/remove', 'post', {
    body: { project: id } satisfies components['schemas']['ProjectRemoveInput'],
  });
}

export type BaseBranchInspection = components['schemas']['InspectBaseBranchResponse'];
export async function inspectProjectBaseBranch(
  source: components['schemas']['InspectBaseBranchBody']
): Promise<BaseBranchInspection> {
  return requestJson('/api/codebases/base-branch', 'post', { body: source });
}
