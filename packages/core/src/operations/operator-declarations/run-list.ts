/**
 * What the two lists of `archon workflow runs` share, `runList` and `runListEnded`: which runs,
 * and how many. Help shows one row per flag for the whole command, so both spread these.
 * `runListLimitWaits` takes the same scope and the same numbers.
 */
import type { RUN_LIST_LIMIT as ListLimit } from '@archon/workflows/run-list';

/**
 * How many rows each of the three lists gives. The type holds it to the numbers the engine prints
 * in a command: a declaration imports no code, so it cannot take them from there.
 */
export const RUN_LIST_LIMIT: typeof ListLimit = { default: 20, max: 500 };

/** Why `--chat-project-id` does not apply to a run list. */
export const RUN_LIST_SCOPE =
  "this command: its scope is --project, --all, or the working directory's project.";

export const RUN_LIST_FLAGS = {
  project: {
    kind: 'string',
    value: '<id|name|key>',
    description: "Another project than the working directory's",
  },
  all: { kind: 'boolean', description: 'All projects, not only the current one' },
  limit: {
    kind: 'integer',
    value: '<n>',
    description: `Max rows (default ${String(RUN_LIST_LIMIT.default)}, at most ${String(RUN_LIST_LIMIT.max)}); with --since it says how many more match`,
  },
} as const;
