/**
 * Pure save/rename/issue logic for the connected builder route. No I/O here —
 * every function is a deterministic transform so it can be unit-tested without
 * `fetch`. `BuilderConnected.tsx` owns the actual skill calls and wires these in.
 */
import type { Issue } from '../types';
import { makeIssue } from '../model/make-issue';
import { HttpError, serverErrorMessage } from '../../lib/http';
import type { ValidateWorkflowResponse, WorkflowSaveSource } from '../../skills/workflows';

/** A client-side error for the panel (rename and new-name checks). */
export function clientIssue(rule: string, message: string): Issue {
  return makeIssue({ rule, severity: 'error', source: 'client', message, path: {} });
}

/** A server-tier error issue for the panel. */
function serverIssue(rule: string, message: string): Issue {
  return makeIssue({ rule, severity: 'error', source: 'server', message, path: {} });
}

/**
 * Map a failed `PUT`/`DELETE` (`HttpError`) into a single `source:'server'`
 * issue for the panel.
 */
export function serverErrorToIssues(err: HttpError): Issue[] {
  return [serverIssue('server.validation', serverErrorMessage(err))];
}

/**
 * Map a `POST /api/workflows/validate` response into panel issues, keeping each
 * issue's node so the panel can select it. Guarantees an error issue when the
 * server says `valid:false`, so Save is never blocked without an explanation.
 */
export function validationToIssues(res: ValidateWorkflowResponse): Issue[] {
  const issues = (res.issues ?? []).map(issue =>
    makeIssue({
      rule: `server.${issue.field}`,
      severity: issue.level,
      source: 'server',
      message: issue.hint === undefined ? issue.message : `${issue.message} ${issue.hint}`,
      path: issue.nodeId === undefined ? {} : { nodeId: issue.nodeId },
    })
  );
  if (!res.valid && blockingErrors(issues).length === 0) {
    issues.push(
      serverIssue(
        'server.validation',
        'The server rejected the workflow but returned no error details.'
      )
    );
  }
  return issues;
}

/** Map a thrown error to panel issues: HttpError → server detail, else a fallback. */
export function errorToIssues(e: unknown, rule: string, fallback: string): Issue[] {
  if (e instanceof HttpError) return serverErrorToIssues(e);
  return [serverIssue(rule, e instanceof Error ? e.message : fallback)];
}

/** The subset of issues that must block a save (severity `'error'`). */
export function blockingErrors(issues: readonly Issue[]): Issue[] {
  return issues.filter(i => i.severity === 'error');
}

/**
 * Bundled and installed-pack workflows open read-only (an installed pack is changed with
 * `archon plugin update`, or copied with `archon plugin copy`); everything else is
 * editable in place. The
 * parameter is widened to `string` so an unrecognised `Workflow.source` (#2578,
 * `WorkflowSource | (string & {})`) can pass through without a cast at the
 * call site — the comparison is the same either way.
 */
export function isReadOnlySource(source: string): boolean {
  return source === 'bundled' || source === 'installed';
}

/**
 * The write scope for a save. A `global` workflow saves back to global; a
 * `project` workflow stays project; a `bundled` (read-only) workflow saves as a
 * project override (Save-as). The parameter is widened to `string` for the
 * same reason `isReadOnlySource` is (#2578): an unrecognised source is not
 * `global`, so it falls to `'project'`, which is the "most permissive"
 * interpretation the issue explicitly defends.
 */
export function saveTargetFor(source: string): WorkflowSaveSource {
  return source === 'global' ? 'global' : 'project';
}

/** Human-readable reason for a blocked rename / rejected new name. */
export function renameReasonMessage(reason: 'collision' | 'noop', to: string): string {
  switch (reason) {
    case 'collision':
      return `A workflow named "${to}" already exists in this project.`;
    case 'noop':
      return 'The new name is the same as the current one.';
  }
}

/** A planned rename decision. On success the caller PUTs the new name, then DELETEs the old. */
export type RenamePlan = { ok: true } | { ok: false; reason: 'collision' | 'noop' };

/**
 * Decide whether a rename from `from` → `to` can proceed. Blocks a no-op
 * (`to === from`) and a collision (`to` already exists in `existingNames`). The
 * name rule itself is the server's: the PUT refuses an invalid name before the
 * old file is touched. The caller executes new-then-old so a failed delete still
 * leaves the authoritative new file on disk.
 */
export function planRename(input: {
  from: string;
  to: string;
  existingNames: readonly string[];
}): RenamePlan {
  const { from, to, existingNames } = input;
  if (to === from) return { ok: false, reason: 'noop' };
  if (existingNames.includes(to)) return { ok: false, reason: 'collision' };
  return { ok: true };
}
