import type { HelpGroup } from './types';

export const homeHelp: HelpGroup = {
  entries: [
    {
      command: 'home',
      subcommand: 'status',
      spec: 'home status',
      description: 'Show what the home holds per project and what the next retention pass frees',
    },
  ],
};
