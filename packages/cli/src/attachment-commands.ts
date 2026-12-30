import type { CommandHelp } from './help-table/types';

/** A subcommand of `skill`, `provider` or `plugin`: its arguments and its help. */
export interface AttachmentCommand
  extends Pick<CommandHelp, 'description' | 'prints' | 'deletes' | 'scopedFlags'> {
  args: string;
}

export const attachmentCommands = {
  skill: {
    add: {
      args: '[path]',
      description: 'Add archon-cli into .claude/skills and .agents/skills',
      prints: 'the folders it writes and that it is done',
      deletes:
        "the archon-cli skill folders already there, with any edit in them, before it writes them\nagain, and the folders of skills Archon has retired. With --pack, only the folders that pack's\nskill was added to before",
      scopedFlags: [
        {
          spec: '--pack <id>',
          description:
            "Add an installed workflow pack's own skill instead, under the name its manifest declares",
        },
      ],
    },
    export: {
      args: '--out <dir>',
      description: 'Write the archon-attention skill /mcp serves into <dir>/archon-attention/',
      prints: 'the folder and how many files it wrote',
      deletes: '<dir>/archon-attention/, which it replaces whole',
      scopedFlags: [
        {
          spec: '--out <dir>',
          description: 'The directory to write the skill folder into (required)',
        },
      ],
    },
  },
  provider: {
    add: {
      args: '<id...>',
      description:
        'Add maintained providers matching this Archon release (connects your agent CLI or SDK)',
      prints: 'for each, the version and the files it installed',
      deletes: 'for a provider already installed, the files of its previous version',
    },
  },
  plugin: {
    search: {
      args: '[words] [--json]',
      description: 'Find plugins listed on archon.diy/plugins',
      prints: 'each plugin with its kind and description; with --json, { generatedAt, plugins }',
      scopedFlags: [
        {
          spec: '--kind <kind>',
          description: 'Only plugins of this kind, such as provider',
        },
      ],
    },
    check: {
      args: '<folder|owner/repo[/path][@tag]> [--json]',
      description:
        'For publishers: whether a plugin can be installed, on which platforms, and what to fix.\nIt never starts the plugin, so a pass does not prove that it runs',
      prints:
        'the plugin, its platforms, problems and warnings;\nwith --json, { installable, ... } with the same facts',
    },
    add: {
      args: '<folder|owner/repo[/path][@tag]>',
      description:
        "Add a plugin from GitHub (default: binary plugins the latest release, workflow packs the default branch),\nor a workflow pack from a folder on this machine, as the folder is now. Files Git ignores are\nleft out; outside a repository, the folder's own .gitignore files decide. A folder that exists is taken\nbefore a GitHub id of the same name. Its pack is added as <owner>/<name> from its manifest",
      prints: 'the version and the files or workflows it installed',
    },
    update: {
      args: '<id>[@tag]',
      description:
        'Reinstall an installed plugin at a tag, or its latest release or default branch;\na pack from a folder, as the folder is now, without the files Git ignores',
      prints: 'the versions and the files or workflows it installed',
      deletes: 'the files of the previous version',
    },
    remove: {
      args: '<id>',
      description: 'Delete the files an installed plugin wrote',
      prints: 'the files it removed',
      deletes:
        'the files its receipt lists, and the receipt; when the receipt does not read, only the receipt',
    },
    copy: {
      args: '<id|bundled-pack>',
      description:
        "Copy an installed or bundled workflow pack into this project's .archon/workflows/",
      prints: 'where the copy is; it refuses a folder already there',
    },
    list: {
      args: '[--json]',
      description: 'Show installed plugins with tag and commit, or the folder a pack came from',
      prints:
        'one line per plugin, installed or set in the config; with --json, { plugins, broken, configured }.\nA pack from a folder has commit null and folder { path, digest }',
      scopedFlags: [
        {
          spec: '--updates',
          description:
            'Also look up, on GitHub or in the folder, what `plugin update` would install for each one',
        },
      ],
    },
  },
} as const satisfies Record<string, Record<string, AttachmentCommand>>;

export function attachmentUsage(command: keyof typeof attachmentCommands): string {
  const specs = Object.entries(attachmentCommands[command]).map(([verb, entry]) =>
    `${verb} ${entry.args}`.trimEnd()
  );
  return `Usage: archon ${command} ${specs.join(' | ')}`;
}

export function isAttachmentVerb<C extends keyof typeof attachmentCommands>(
  command: C,
  verb: string | undefined
): verb is keyof (typeof attachmentCommands)[C] & string {
  return verb !== undefined && Object.hasOwn(attachmentCommands[command], verb);
}
