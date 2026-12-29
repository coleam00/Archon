export const attachmentCommands = {
  skill: {
    add: {
      args: '[path]',
      description: 'Add archon-cli into .claude/skills and .agents/skills',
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
    },
  },
  provider: {
    add: {
      args: '<id...>',
      description:
        'Add maintained providers matching this Archon release (connects your agent CLI or SDK)',
    },
  },
  plugin: {
    search: {
      args: '[words]',
      description: 'Find plugins listed on archon.diy/plugins',
      scopedFlags: [
        {
          spec: '--kind <kind>',
          description: 'Only plugins of this kind, such as provider',
        },
      ],
    },
    check: {
      args: '<folder|owner/repo[/path][@tag]>',
      description:
        'For publishers: whether a plugin can be installed, on which platforms, and what to fix',
    },
    add: {
      args: '<owner/repo[/path][@tag]>',
      description:
        'Add a plugin from GitHub (default: binary plugins the latest release, workflow packs the default branch)',
    },
    update: {
      args: '<id>[@tag]',
      description:
        'Reinstall an installed plugin at a tag, or its latest release or default branch',
    },
    remove: {
      args: '<id>',
      description: 'Delete the files an installed plugin wrote',
    },
    copy: {
      args: '<id|bundled-pack>',
      description:
        "Copy an installed or bundled workflow pack into this project's .archon/workflows/",
    },
    list: {
      args: '',
      description: 'Show installed plugins with tag and commit',
      scopedFlags: [
        {
          spec: '--updates',
          description: 'Also ask GitHub what `plugin update` would install for each one',
        },
      ],
    },
  },
} as const;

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
