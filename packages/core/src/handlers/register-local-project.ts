import { existsSync } from 'fs';
import { findRepoRoot, trustRegisteredPath } from '@archon/git';
import { canonicalPath } from '@archon/paths/canonical-path';
import type { ProjectBaseBranchInspection } from '../schemas/codebase';
import { findRegisteredCheckout } from '../services/codebase-checkout-resolver';
import type { Codebase } from '../types';
import type { IWorkflowHostStore } from '../workflows/host-store';
import {
  existingRepository,
  inspectProjectBaseBranch,
  ProjectRegistrationError,
  registerFolder,
  registerRepository,
  registrationResult,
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
 * path in no git repository when the caller did not choose folder; the caller
 * says how to choose it (`projectAdd`'s `folder` input, `workflow run --folder`).
 */
export type LocalProjectRegistration =
  | { status: 'registered'; result: RegisterResult }
  | { status: 'not_a_repository'; path: string };

/** Where an unregistered local path registers. */
export type LocalProjectTarget =
  | { kind: 'folder' | 'repo'; path: string }
  | { kind: 'not_a_repository'; path: string };

/**
 * Who holds a local path, or where it would go. An exact row answers first,
 * before anything reads the filesystem, so a repeat answers the same on every
 * surface even while the checkout is unavailable. Otherwise a folder only when
 * the caller chose folder, else the git repository the path is in, held at its
 * root by the project that owns that checkout (an older version's subdirectory
 * row included). A folder project at that root is refused rather than answered
 * as a repository. `path` is where it landed: the canonical path for an exact
 * row, else the repository root.
 */
export type LocalProjectDecision =
  | { kind: 'held'; codebase: Codebase; exact: boolean; path: string }
  | { kind: 'new'; target: { kind: 'folder' | 'repo'; path: string } }
  | { kind: 'not_a_repository'; path: string };

export async function decideLocalProject(
  codebases: Pick<
    IWorkflowHostStore['codebases'],
    'findCodebaseByDefaultCwd' | 'listCodebaseClaims'
  >,
  path: string,
  { folder, mode }: { folder?: boolean; mode: TargetMode }
): Promise<LocalProjectDecision> {
  const canonical = await canonicalPath(path);
  const exact = await codebases.findCodebaseByDefaultCwd(canonical);
  if (exact) return { kind: 'held', codebase: exact, exact: true, path: canonical };
  const target = await localProjectTarget(canonical, { folder, mode });
  if (target.kind === 'not_a_repository') return target;
  if (target.kind === 'folder') return { kind: 'new', target };
  const owner = await findRegisteredCheckout(target.path, codebases);
  if (owner?.kind === 'folder')
    throw new ProjectRegistrationError(
      `Project "${owner.name}" is already registered as a folder project at ${owner.default_cwd}, not as a repository. ` +
        'Use that project, or register this directory as a folder project.'
    );
  return owner
    ? { kind: 'held', codebase: owner, exact: false, path: target.path }
    : { kind: 'new', target };
}

/** The one rule for registering a local path, on every surface; see {@link decideLocalProject}. */
export async function registerLocalProject(
  codebases: IWorkflowHostStore['codebases'],
  request: LocalProjectRequest
): Promise<LocalProjectRegistration> {
  const decision = await decideLocalProject(codebases, request.path, {
    folder: request.folder,
    mode: 'write',
  });
  if (decision.kind === 'not_a_repository')
    return { status: 'not_a_repository', path: decision.path };
  const options = { name: request.name, baseBranch: request.baseBranch };
  if (decision.kind === 'held') {
    const { codebase } = decision;
    if (request.folder && codebase.kind !== 'folder')
      throw new ProjectRegistrationError(
        `Project "${codebase.name}" is already registered as a repo at ${codebase.default_cwd}; cannot register it as a folder project.`
      );
    // An exact row answers as it is; a checkout found through Git keeps its remote check.
    if (decision.exact) {
      rejectExistingChoice(codebase, options);
      return { status: 'registered', result: registrationResult(codebase, true) };
    }
    return { status: 'registered', result: await existingRepository(codebase, options) };
  }
  const { target } = decision;
  const result =
    target.kind === 'folder'
      ? await registerFolder(codebases, target.path, request.name, options)
      : await registerRepository(codebases, target.path, options);
  return { status: 'registered', result };
}

/** `write` registers, so it trusts the checkout for Git; `preview` must leave no trace. */
type TargetMode = 'write' | 'preview';

/** Where an unregistered local path goes: as a folder, at its repository's root, or nowhere. */
export async function localProjectTarget(
  canonical: string,
  { folder, mode }: { folder?: boolean; mode: TargetMode }
): Promise<LocalProjectTarget> {
  if (folder) return { kind: 'folder', path: canonical };
  if (mode === 'write') await trustRegisteredPath(canonical);
  let root: string | null;
  try {
    root = await findRepoRoot(canonical);
  } catch (error) {
    if (!existsSync(canonical))
      throw new ProjectRegistrationError(`Path does not exist: ${canonical}`);
    throw new ProjectKindDetectionError(error);
  }
  return root
    ? { kind: 'repo', path: await canonicalPath(root) }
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
  const canonical = await canonicalPath(path);
  if (await codebases.findCodebaseByDefaultCwd(canonical)) return { kind: 'registered' };
  const target = await localProjectTarget(canonical, { mode: 'preview' });
  if (target.kind === 'not_a_repository') return { kind: 'folder' };
  if ((await findRegisteredCheckout(target.path, codebases))?.kind === 'repo')
    return { kind: 'registered' };
  return inspectProjectBaseBranch({ path: target.path }, options);
}
