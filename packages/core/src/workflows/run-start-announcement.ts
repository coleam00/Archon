import { spellRunCommand, type IWorkflowPlatform } from '@archon/workflows/deps';
import { consoleRunUrl } from '../utils/console-url';

/**
 * What a conversation is told when a run started for it starts: its id, its console link (or
 * that the install has no public URL to link), and how to cancel it on `platform`.
 */
export function runStartAnnouncement(
  platform: IWorkflowPlatform,
  workflowName: string,
  runId: string
): string {
  const url = consoleRunUrl(runId);
  return [
    `🚀 Started **${workflowName}**, run \`${runId}\`.`,
    // The link is part of the notice; an install that has not said where its console is
    // public says so instead of guessing an address.
    url ? `View it: ${url}` : 'No console link: set ARCHON_PUBLIC_URL to link runs here.',
    `Cancel it: \`${spellRunCommand(platform, 'cancel', runId)}\``,
  ].join('\n');
}
