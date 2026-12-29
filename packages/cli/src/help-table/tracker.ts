import { operationEntry } from './options';
import type { HelpGroup } from './types';

export const trackerHelp: HelpGroup = {
  entries: [
    {
      kind: 'command',
      command: 'tracker',
      subcommand: 'sync',
      spec: 'tracker sync [--json]',
      description:
        "Bring every tracked project's item tracker up to date in one pass (no server needed)",
      prints:
        'for each tracked project, what the pass did or why it did not run;\nwith --json, { ok, projects }',
    },
    operationEntry(
      'trackerRelease',
      "Let go of a project's tracker pass held by a process this host cannot prove gone"
    ),
  ],
};
