/** What is wrong with a configuration a person wrote, in one line for every report of it. */
import { joinCauseMessages } from '@archon/paths/log-error-serializer';
import { z } from 'zod';

type Issue = z.core.$ZodIssue;

/** An issue by field. One of a union is its closest member's: the one with the fewest problems. */
function issueTexts(issue: Issue, root: readonly PropertyKey[]): string[] {
  const path = [...root, ...issue.path];
  if (issue.code === 'invalid_union' && issue.errors.length > 0) {
    const closest = issue.errors.reduce((best, next) => (next.length < best.length ? next : best));
    if (closest.length > 0) return closest.flatMap(inner => issueTexts(inner, path));
  }
  return [`${path.map(String).join('.') || '(root)'}: ${issue.message}`];
}

/** An error's text: by field, under `root`, for a schema failure. */
export function problemsText(error: unknown, root?: string): string {
  if (error instanceof z.ZodError)
    return error.issues
      .flatMap(issue => issueTexts(issue, root === undefined ? [] : [root]))
      .join('; ');
  return error instanceof Error ? error.message : String(error);
}

/** An error's message with its causes', for the operator who reads the pass's report. */
export function causeChain(error: unknown): string {
  const messages: string[] = [];
  for (let current = error; current !== undefined; ) {
    messages.push(current instanceof Error ? current.message : String(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return joinCauseMessages(messages);
}
