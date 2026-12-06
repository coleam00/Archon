import { existsSync } from 'fs';
import { findRepoRoot, trustRegisteredPath } from '@archon/git';
import { canonicalizeProjectPath } from '@archon/paths';
import type { ProjectBaseBranchInspection } from '../schemas/codebase';
import { findRegisteredCheckout } from '../services/codebase-checkout-resolver';
import type { Codebase } from '../types';
import type { IWorkflowHostStore } from '../workflows/host-store';
import {
  existingRegistration,
  inspectProjectBaseBranch,
  ProjectRegistrationError,
  registerFolder,
  registerRepository,
  rejectExistingChoice,
  type CloneOptions,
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

/** Where an unregistered local path registers. */
export type LocalProjectTarget =
  | { kind: 'folder' | 'repo'; path: string }
  | { kind: 'not_a_repository'; path: string };

/**
 * The one rule for registering a local path, on every surface. A path already
 * registered exactly answers with its row unchanged, so a repeat succeeds even
 * when its checkout is unavailable; only a request that would change it (a folder
 * choice on a repository, a base branch) is refused. Otherwise a folder project
 * only when the caller chose folder, else the git repository the path is in,
 * stored at the repository root. A path in no repository is refused.
 */
export async function registerLocalProject(
  codebases: IWorkflowHostStore['codebases'],
  request: LocalProjectRequest
): Promise<LocalProjectRegistration> {
  const canonical = await canonicalizeProjectPath(request.path);
  // An exact row decides before anything reads the filesystem, so a repeat
  // answers the same on every surface even while the checkout is unavailable.
  const exact = await codebases.findCodebaseByDefaultCwd(canonical);
  if (exact) return { status: 'registered', result: exactRegistration(exact, request) };
  // Registration trusts the checkout; a preview through `localProjectTarget` does not.
  if (!request.folder) await trustRegisteredPath(canonical);
  const target = await localProjectTarget(canonical, request.folder);
  if (target.kind === 'not_a_repository') return { status: 'not_a_repository', path: target.path };
  const options = { name: request.name, baseBranch: request.baseBranch };
  const result =
    target.kind === 'folder'
      ? await registerFolder(codebases, target.path, request.name, options)
      : await registerRepository(codebases, target.path, options);
  return { status: 'registered', result };
}

function exactRegistration(existing: Codebase, request: LocalProjectRequest): RegisterResult {
  if (request.folder && existing.kind !== 'folder')
    throw new ProjectRegistrationError(
      `Project "${existing.name}" is already registered as a repo at ${existing.default_cwd}; cannot register it as a folder project.`
    );
  rejectExistingChoice({ baseBranch: request.baseBranch });
  return existingRegistration(existing);
}

/** Where an unregistered local path registers: as a folder, at its repository's root, or nowhere. */
export async function localProjectTarget(
  path: string,
  folder?: boolean
): Promise<LocalProjectTarget> {
  const canonical = await canonicalizeProjectPath(path);
  if (folder) return { kind: 'folder', path: canonical };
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

/**
 * What adding a local path would do, for a form to show before it submits: by the
 * same rule as {@link registerLocalProject}, `registered` when it answers with an
 * existing project, `folder` when the path is in no repository, else the
 * repository root's remote default branch.
 */
export async function inspectLocalProject(
  codebases: Pick<
    IWorkflowHostStore['codebases'],
    'findCodebaseByDefaultCwd' | 'listCodebaseClaims'
  >,
  path: string,
  options: CloneOptions = {}
): Promise<ProjectBaseBranchInspection> {
  if (await codebases.findCodebaseByDefaultCwd(await canonicalizeProjectPath(path)))
    return { kind: 'registered' };
  const target = await localProjectTarget(path);
  if (target.kind === 'not_a_repository') return { kind: 'folder' };
  if ((await findRegisteredCheckout(target.path, codebases))?.kind === 'repo')
    return { kind: 'registered' };
  return inspectProjectBaseBranch({ path: target.path }, options);
}
