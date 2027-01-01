/**
 * Who continues a run whose pause an operator answered or whose event wait they signalled: one
 * host fact (does this host wake runs), two run facts (is it this Archon home's, may a
 * continuation host take it up) and whether a waker passes on the install (`wakerStanding`, the rule
 * attention reads). The one place these become a result, so every surface says the same for the
 * same state.
 */
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { z } from 'zod';
import type { AttentionItemDeps } from './attention-items';
import { wakerStanding } from '../workflows/wake-last-pass';
import { installWakerCommands } from './attention-queue';
import { otherHome } from './workflow/run-actions';
import { otherHomeShape } from '../workflows/continuation-outcome';
import { locateRunSource } from '@archon/workflows/workflow-source';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';

/**
 * Whether this host wakes due runs. Host-owned: core never reads host configuration for it.
 * - `wakes`: this host's wake pass continues a due run (a server's continuation scheduler).
 * - `no_wake_server`: a server running with `--no-wake`. It wakes no runs, and as the
 *   install's server it is no waker to start either.
 * - `wakes_none`: a process that wakes no runs and serves nothing, such as the CLI.
 */
export type HostWaking = 'wakes' | 'no_wake_server' | 'wakes_none';

/** The host fact who-continues-a-run reads, for an answer and for a signal. */
export interface HostWakingDeps {
  hostWaking: HostWaking;
}

/** What answering reads beyond the attention deps: who continues an answered run. */
export interface AnswerDeps extends AttentionItemDeps, HostWakingDeps {}

/**
 * Who continues a run whose pause was answered or whose event wait was signalled.
 * - `scheduled`: a waker, this host's or another on the install, continues the run. It says
 *   who continues the run, not that the continuation succeeds.
 * - `not_scheduled`: no waker runs on this install, so nothing continues the run until someone
 *   acts: `wakeWith` lists the commands that start a waker, and `resumeCommand` continues the
 *   run by hand.
 * - `waker_unknown`: whether a waker continues the run cannot be known here (an installed job,
 *   or a waker on another host), with the same commands for a run that stays paused.
 * - `not_continuable`: no continuation host takes the run up (a container run, for one), so
 *   only `resumeCommand` continues it.
 * - `other_home`: the run belongs to another Archon home on the same database, so nothing on this
 *   install continues it. `message` says where it goes on.
 * Each command is the CLI's, which every surface prints as it is.
 */
export const runContinuationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('scheduled') }),
  z.object({
    kind: z.literal('not_scheduled'),
    wakeWith: z.array(z.string()).min(1),
    resumeCommand: z.string(),
  }),
  z.object({
    kind: z.literal('waker_unknown'),
    wakeWith: z.array(z.string()).min(1),
    resumeCommand: z.string(),
  }),
  z.object({ kind: z.literal('not_continuable'), resumeCommand: z.string() }),
  z.object(otherHomeShape),
]);
export type RunContinuation = z.infer<typeof runContinuationSchema>;

/** Who continues `run`, eligible for a continuation host when `continues`. */
export async function runContinuation(
  {
    hostWaking,
    queue: { store },
  }: HostWakingDeps & { queue: { store: Pick<IWorkflowStore, 'canBeShared'> } },
  run: Pick<WorkflowRun, 'id' | 'metadata'>,
  continues: boolean
): Promise<RunContinuation> {
  const source = await locateRunSource(store, run);
  if (source.kind === 'other_home')
    return { kind: 'other_home', ...otherHome(run.id, source.host) };
  const resumeCommand = spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', run.id);
  if (!continues) return { kind: 'not_continuable', resumeCommand };
  // A host that wakes runs is itself the waker, so it needs no record of one.
  if (hostWaking === 'wakes') return { kind: 'scheduled' };
  const { standing } = await wakerStanding(new Date());
  if (standing === 'present') return { kind: 'scheduled' };
  return {
    kind: standing === 'absent' ? 'not_scheduled' : 'waker_unknown',
    wakeWith: await installWakerCommands(hostWaking),
    resumeCommand,
  };
}
