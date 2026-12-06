import { existsSync } from 'fs';
import { findRepoRoot, trustRegisteredPath } from '@archon/git';
import { canonicalizeProjectPath } from '@archon/paths';
import type { IWorkflowHostStore } from '../workflows/host-store';
import {
  ProjectRegistrationError,
  registerFolder,
  registerRepository,
  type RegisterResult,
} from './clone';

export class ProjectKindDetectionError extends Error {
  constructor(cause: unknown) {
    super(
      'Could not determine whether the path is a git repository (git failed — is git installed and the path readable?). Nothing was registered; retry once the underlying issue is resolved.',
      { cause }
    );
    this.name = 'ProjectKindDetectionError';
  }
}

/** A local path to register. `folder` is set only when the caller chose a folder project. */
export interface LocalProjectRequest {
  path: string;
  folder?: boolean;
  name?: string;
  baseBranch?: string;
}

/**
 * What registering a local path did. `not_a_repository` is the refusal of a
 * path in no git repository when the caller did not choose folder; each surface
 * says how to choose it (`--folder`, `"folder": true`, `/register-project --folder`).
 */
export type LocalProjectRegistration =
  | { status: 'registered'; result: RegisterResult }
  | { status: 'not_a_repository'; path: string };

/** Where a local path registers: as a folder, at its repository's root, or nowhere. */
export type LocalProjectTarget =
  | { kind: 'folder' | 'repo'; path: string }
  | { kind: 'not_a_repository'; path: string };

/**
 * The one rule for registering a local path, on every surface: a folder project
 * only when the caller chose folder, otherwise the git repository the path is
 * in, stored at the repository root. A path in no repository is refused. A path
 * already registered exactly keeps its row, so a project an older binary
 * registered at a subdirectory is found again rather than registered twice.
 */
export async function registerLocalProject(
  codebases: IWorkflowHostStore['codebases'],
  request: LocalProjectRequest
): Promise<LocalProjectRegistration> {
  const target = await localProjectTarget(codebases, request.path, request.folder);
  if (target.kind === 'not_a_repository') return { status: 'not_a_repository', path: target.path };
  const options = { name: request.name, baseBranch: request.baseBranch };
  const result =
    target.kind === 'folder'
      ? await registerFolder(codebases, target.path, request.name, options)
      : await registerRepository(codebases, target.path, options);
  return { status: 'registered', result };
}

export async function localProjectTarget(
  codebases: Pick<IWorkflowHostStore['codebases'], 'findCodebaseByDefaultCwd'>,
  path: string,
  folder?: boolean
): Promise<LocalProjectTarget> {
  const canonical = await canonicalizeProjectPath(path);
  if (folder) return { kind: 'folder', path: canonical };
  const registered = await codebases.findCodebaseByDefaultCwd(canonical);
  if (registered) return { kind: registered.kind, path: canonical };
  await trustRegisteredPath(canonical);
  let root: string | null;
  try {
    root = await findRepoRoot(canonical);
  } catch (error) {
    if (!existsSync(canonical))
      throw new ProjectRegistrationError(`Path does not exist: ${canonical}`);
    throw new ProjectKindDetectionError(error);
  }
  return root
    ? { kind: 'repo', path: await canonicalizeProjectPath(root) }
    : { kind: 'not_a_repository', path: canonical };
}
