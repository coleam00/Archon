import type { HelpGroup } from './types';

export const metricsHelp: HelpGroup = {
  entries: [
    {
      kind: 'command',
      command: 'metrics',
      spec: 'metrics [name] [--json]',
      description: 'Aggregate metric records by name, window and instrument',
      prints:
        "a table per metric, and with --project its packs' item metrics;\nwith --json, the same report as one JSON document",
      scopedFlags: [
        {
          spec: '--since <40m|7d|24h|2w|ISO>',
          description: 'Window start: a duration before --until, or a date (default 30d)',
        },
        { spec: '--until <ISO>', description: 'Window end, exclusive (default now)' },
        { spec: '--subject <s>', description: 'Only records about this subject' },
        {
          spec: '--compare <ISO>',
          description: 'Compare records from runs started before and after this time',
        },
        {
          spec: '--by-model <node>',
          description: 'Split records by the model that ran this node (not with --compare)',
        },
        {
          spec: '--by-dimension <key>',
          description: 'Split records by their value for this dimension (not with --by-model)',
        },
        {
          spec: '--project <id|name|key>',
          description: "Only records from this codebase, and its packs' item metrics",
        },
      ],
    },
  ],
};
