import { operationEntry } from './options';
import type { HelpGroup } from './types';

export const metaHelp: HelpGroup = {
  entries: [
    {
      kind: 'command',
      command: 'docs',
      spec: 'docs [<page>[#<heading>]]',
      description:
        "Read this version's documentation offline: what to read when and the folder holding\nevery page and example pack, or one page as Markdown",
      prints:
        'the list of pages, each with when to read it, and the folder; with a page, that page',
    },
    {
      kind: 'command',
      command: 'validate',
      subcommand: 'workflows',
      spec: 'validate workflows [name] [--json]',
      description: "Validate one workflow, or the project's and the Archon home's own",
      prints:
        'the commit and how many uncommitted files it read, each workflow with its problems, then the totals and how many workflows were not checked;\nwith --json, { checked, results, summary }, and with --workflow-source also its source',
      scopedFlags: [
        {
          spec: '--all',
          description:
            "Also validate the bundled and installed workflows; outside a project, those and the home's,\nand what only a project supplies is listed as not checked",
        },
        {
          spec: '--workflow-source <dir>',
          description:
            "Validate this directory's own workflows, with their commands, scripts and manifest,\nas workflow try --source reads them, without those Git ignores in a pack folder;\nconfig and pack settings stay with the project, and outside a project are not checked",
        },
      ],
    },
    operationEntry(
      'workflowValidate',
      "Validate a registered project's workflows, from any directory"
    ),
    {
      kind: 'command',
      command: 'validate',
      subcommand: 'commands',
      spec: 'validate commands [name] [--json]',
      description: 'Validate one command file, or every command file and script',
      prints:
        'each command and script with its problems, then the totals, or with a name that command alone;\nwith --json, { results, scripts, summary }, or with a name { commandName, valid, issues }',
    },
    {
      kind: 'command',
      command: 'version',
      spec: 'version, --version, -V',
      description: 'Show version info (also -v when used alone)',
      prints: 'the version, platform, build and database kind',
    },
    {
      kind: 'command',
      command: 'help',
      spec: 'help [command] [subcommand]',
      description: 'Show this help message',
      prints: "the global index; after a command's words, that command's help",
    },
  ],
};
