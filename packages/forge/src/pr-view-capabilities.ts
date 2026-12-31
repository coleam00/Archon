/** Capability tokens for the optional parts of `pr.view`, which older plugins do not answer. */

/**
 * The capability a plugin advertises when it answers a `pr.view` head selector
 * with `state: "any"`. An older plugin would ignore the field and answer for the
 * open pull request only, so the host refuses the request without it.
 */
export const PR_VIEW_ANY_STATE = 'pr.view:any-state';
/**
 * The capability a plugin advertises when it answers a `pr.view` head selector without
 * `headRepo`. An older plugin requires the field, so the host refuses the request without it.
 */
export const PR_VIEW_ANY_HEAD_REPO = 'pr.view:any-head-repo';
