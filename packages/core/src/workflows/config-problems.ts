/** What is wrong with a configuration a person wrote, in one line for every report of it. */
import { z } from 'zod';

/** An error's text: by field, under `root`, for a schema failure. */
export function problemsText(error: unknown, root?: string): string {
  if (error instanceof z.ZodError)
    return error.issues
      .map(issue => {
        const path = [...(root === undefined ? [] : [root]), ...issue.path].join('.');
        return `${path || '(root)'}: ${issue.message}`;
      })
      .join('; ');
  return error instanceof Error ? error.message : String(error);
}
