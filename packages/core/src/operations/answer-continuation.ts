/**
 * Who continues a run whose pause an operator answered: one host fact (does this host wake
 * runs) and one run fact (may a continuation host take it up), with the install's wakers.
 * A signal names its wakers from the same host fact (`hostWakerCommands`).
 */
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { z } from 'zod';
import type { AttentionItemDeps } from './attention-items';
import { installWakerCommands } from './attention-queue';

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
 * The commands that start a waker, as this host names them. Read only on a host that wakes
 * none: the list reads the install config, which no other answer or signal needs.
 */
export function hostWakerCommands(deps: HostWakingDeps): Promise<string[]> {
  return installWakerCommands(deps.hostWaking === 'no_wake_server');
}

/**
 * Who continues a run whose pause was answered. The host says whether it wakes runs
 * (`HostWaking`); the run says whether a continuation host may take it up.
 * - `scheduled`: this host's next wake pass takes the run up. It says who continues the run,
 *   not that the continuation succeeds.
 * - `not_scheduled`: this host wakes no runs. A waker running on the install continues the
 *   run; `wakeWith` lists the commands that start one, and `resumeCommand` continues it by
 *   hand when none runs.
 * - `not_continuable`: no continuation host takes the run up (a container run, for one), so
 *   only `resumeCommand` continues it.
 * Each command is the CLI's, which every surface prints as it is.
 */
export const answerContinuationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('scheduled') }),
  z.object({
    kind: z.literal('not_scheduled'),
    wakeWith: z.array(z.string()).min(1),
    resumeCommand: z.string(),
  }),
  z.object({ kind: z.literal('not_continuable'), resumeCommand: z.string() }),
]);
export type AnswerContinuation = z.infer<typeof answerContinuationSchema>;

/** Who continues answered run `runId`, eligible for a continuation host when `continues`. */
export async function answerContinuation(
  deps: AnswerDeps,
  runId: string,
  continues: boolean
): Promise<AnswerContinuation> {
  if (continues && deps.hostWaking === 'wakes') return { kind: 'scheduled' };
  const resumeCommand = spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId);
  if (!continues) return { kind: 'not_continuable', resumeCommand };
  return { kind: 'not_scheduled', wakeWith: await hostWakerCommands(deps), resumeCommand };
}
