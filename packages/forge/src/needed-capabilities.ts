import {
  CHECKS_COMMIT_SINCE,
  PR_VIEW_ANY_HEAD_REPO,
  PR_VIEW_ANY_STATE,
  RESOLVE_SUBJECT,
  type ForgeRequest,
} from './operations';

/**
 * The capabilities a plugin must declare to answer `request`: its operation, and the token of
 * a field an older plugin would ignore. `lacking` says what a plugin without it does not do.
 */
export function neededCapabilities(
  request: ForgeRequest
): { capability: string; lacking: string }[] {
  const needed = [{ capability: request.op as string, lacking: `support ${request.op}` }];
  if (request.op === 'resolve' && request.web === true)
    needed.push({
      capability: RESOLVE_SUBJECT,
      lacking: 'resolve an issue or pull request URL',
    });
  if (
    request.op === 'pr.view' &&
    request.selector.kind === 'head' &&
    request.selector.state === 'any'
  )
    needed.push({
      capability: PR_VIEW_ANY_STATE,
      lacking: 'support pr.view of a head in any state',
    });
  if (
    request.op === 'pr.view' &&
    request.selector.kind === 'head' &&
    request.selector.headRepo === undefined
  )
    needed.push({
      capability: PR_VIEW_ANY_HEAD_REPO,
      lacking: 'support pr.view of a head in any repository',
    });
  if (
    request.op === 'checks.commit' &&
    request.at.kind === 'branch' &&
    request.at.sinceCommit !== undefined
  )
    needed.push({
      capability: CHECKS_COMMIT_SINCE,
      lacking: 'support checks.commit of a branch since a commit',
    });
  return needed;
}
