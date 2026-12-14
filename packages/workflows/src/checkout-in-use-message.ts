import { formatDuration } from '@archon/paths/duration';
import type { IWorkflowPlatform } from './deps';
import { spellRunCommand, spellWorkflowCommand } from './deps';
import { pauseAnswerLines } from './pause-answer';
import { eventWaitRef, signalWaitCommand } from './run-queue-items';
import type { WorkflowRun } from './schemas';
import { pendingWorkflowWaitDeadline, runAttention, type RunAttention } from './schemas';
import { describeOperatorPause, operatorPause } from './schemas/operator-pause';

/** Spell a workflow action the way the surface rendering the message accepts it. */
export function formatRunCommand(
  platform: IWorkflowPlatform,
  action: string,
  shortId?: string
): string {
  return spellWorkflowCommand(platform, shortId ? `${action} ${shortId}` : action);
}

/** Explain which run holds the checkout and what the user can do about it. */
export function checkoutInUseMessage(
  platform: IWorkflowPlatform,
  activeWorkflow: WorkflowRun
): string {
  const duration = phaseDuration(activeWorkflow);
  const shortId = activeWorkflow.id.slice(0, 8);

  let stateLine: string;
  let actionLines: string;
  if (activeWorkflow.status === 'paused') {
    ({ stateLine, actionLines } = pausedCheckoutState(platform, activeWorkflow));
    actionLines +=
      // Cancel stops live work, and a paused run has none: abandon discards it.
      `• Discard it: \`${spellRunCommand(platform, 'abandon', activeWorkflow.id)}\`\n` +
      '• Use a different branch: `--branch <other>`';
  } else {
    const verb = activeWorkflow.status === 'pending' ? 'starting' : 'running';
    stateLine = `${verb} ${duration}, run \`${shortId}\``;
    // Cancel only accepts a running run; a pending one has nothing executing yet.
    const cancelLine =
      activeWorkflow.status === 'running'
        ? `• Cancel it: \`${spellRunCommand(platform, 'cancel', activeWorkflow.id)}\`\n`
        : '';
    actionLines =
      `• Wait for it to finish: \`${formatRunCommand(platform, 'status')}\`\n` +
      cancelLine +
      `• If its process is gone: \`${spellRunCommand(platform, 'abandon', activeWorkflow.id)}\`\n` +
      '• Use a different branch: `--branch <other>`';
  }
  return (
    `❌ **This worktree is in use** by \`${activeWorkflow.workflow_name}\` ` +
    `(${stateLine}).\n${actionLines}`
  );
}

/** What lets a paused run continue, one `• ` line each, as its checkout notices say it. */
export function pausedRunActionLines(platform: IWorkflowPlatform, pausedRun: WorkflowRun): string {
  return pausedCheckoutState(platform, pausedRun).actionLines;
}

function phaseDuration(run: WorkflowRun): string {
  const since = run.active_phase_started_at ?? run.started_at;
  return formatDuration(Date.now() - since.getTime());
}

function pausedCheckoutState(
  platform: IWorkflowPlatform,
  activeWorkflow: WorkflowRun
): { stateLine: string; actionLines: string } {
  const duration = phaseDuration(activeWorkflow);
  const shortId = activeWorkflow.id.slice(0, 8);
  let stateLine: string, actionLines: string;
  const attention = runAttention(activeWorkflow);
  const wait = pendingWorkflowWaitDeadline(activeWorkflow);
  const pause = operatorPause(activeWorkflow);
  if (pause !== null) {
    // An operator pause asks nothing; a gate or wait left on the row is history.
    stateLine = `${describeOperatorPause(pause)} (run \`${shortId}\`)`;
    actionLines = `• Resume it: \`${spellRunCommand(platform, 'resume', activeWorkflow.id)}\`\n`;
  } else if (attention?.kind === 'attention') {
    stateLine = `paused, needs attention (${duration} since phase began, run \`${shortId}\`)`;
    actionLines = `• Answer it: ${attention.message}\n${bullets(pauseAnswerLines(platform, attention))}`;
  } else if (wait) {
    const waitingFor =
      wait.kind === 'event'
        ? `for event \`${wait.event}\` until`
        : wait.kind === 'quota'
          ? 'on a provider usage or rate limit, trying again at'
          : 'until';
    stateLine = `paused waiting ${waitingFor} ${wait.resumeAt} (${duration} since phase began, run \`${shortId}\`)`;
    const ref = eventWaitRef(activeWorkflow);
    actionLines =
      (wait.kind !== 'event' || ref === undefined
        ? ''
        : `• Signal event \`${wait.event}\`: \`${signalWaitCommand(platform, ref)}\`\n`) +
      `• Wait until ${wait.resumeAt}: \`${formatRunCommand(platform, 'status')}\`\n`;
  } else if (attention?.kind === 'blocked_on_children') {
    // The parent takes no answer of its own; it continues when its sub-runs finish.
    const { childRunIds } = attention;
    stateLine = `paused waiting on sub-runs (${duration} since phase began, run \`${shortId}\`)`;
    actionLines = `• Check sub-runs ${childRunIds.map(id => `\`${id}\``).join(', ')}: \`${formatRunCommand(platform, 'status')}\`\n`;
  } else {
    ({ stateLine, actionLines } = gateCheckoutState(
      platform,
      activeWorkflow.id,
      attention,
      `${duration} since phase began, run \`${shortId}\``
    ));
  }
  return { stateLine, actionLines };
}

/**
 * A run paused at a gate: how to answer it. A gate resolved and awaiting resume, or a pause
 * nothing describes, takes no answer, so it offers the read that shows more.
 */
function gateCheckoutState(
  platform: IWorkflowPlatform,
  runId: string,
  attention: RunAttention | null,
  when: string
): { stateLine: string; actionLines: string } {
  return attention?.kind === 'awaiting_response'
    ? {
        stateLine: `paused waiting for user input (${when})`,
        actionLines: bullets(pauseAnswerLines(platform, attention)),
      }
    : {
        stateLine: `paused (${when})`,
        actionLines: `• Inspect it: \`${formatRunCommand(platform, 'get', runId)}\`\n`,
      };
}

const bullets = (lines: readonly string[]): string => lines.map(line => `• ${line}\n`).join('');
