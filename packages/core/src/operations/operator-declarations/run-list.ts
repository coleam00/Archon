/**
 * What the two lists of `archon workflow runs` share, `runList` and `runListEnded`: the flags
 * that say which runs, and how many.
 */

import { CWD_PROJECT_ON_CLI } from './scopes';

/** How many runs either list gives: without `limit`, and at most. */
export const RUN_LIST_LIMIT = { default: 20, max: 500 } as const;

/** Why `--chat-project-id` does not apply to a run list. */
export const RUN_LIST_SCOPE =
  "this command: its scope is --project, --all, or the working directory's project.";

export const RUN_LIST_FLAGS = {
  project: {
    kind: 'string',
    value: '<id|name|key>',
    onCli: CWD_PROJECT_ON_CLI,
  },
  all: { kind: 'boolean' },
  limit: {
    kind: 'integer',
    value: '<n>',
  },
} as const;
