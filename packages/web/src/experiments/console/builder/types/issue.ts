/** Issue types for the builder's validation panel. */

/** Issue severity. */
export type Severity = 'error' | 'warning' | 'info';

/**
 * Who produced the issue: the builder itself (import round-trip, rename and
 * new-name checks) or the server (`POST /api/workflows/validate`, save errors).
 * Workflow validation is the server's alone.
 */
export type IssueSource = 'client' | 'server';

/** Locates an issue within the workflow (all optional — graph-level issues omit them). */
export interface IssuePath {
  nodeId?: string;
  field?: string;
  atomIndex?: number;
}

declare const ISSUE_ID_BRAND: unique symbol;

/**
 * Branded issue id. Constructing one outside `makeIssue` is a compile error,
 * so every `Issue.id` in the system is guaranteed to be the stable
 * (rule, path, message) hash that dedup and cross-render identity rely on.
 */
export type IssueId = string & { readonly [ISSUE_ID_BRAND]: true };

/** A single validation finding. `id` is a stable hash of (rule, path, message). */
export interface Issue {
  id: IssueId;
  rule: string;
  severity: Severity;
  source: IssueSource;
  message: string;
  path: IssuePath;
}
