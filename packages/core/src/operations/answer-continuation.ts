/**
 * Who continues a run whose pause an operator answered: one host fact (does this host wake
 * runs) and one run fact (may a continuation host take it up), with the install's wakers.
 */
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { z } from 'zod';
import type { AttentionItemDeps } from './attention-items';
import { installWakerCommands } from './attention-queue';

/** What answering reads beyond the attention deps: who continues an answered run. */
export interface AnswerDeps extends AttentionItemDeps {
  /**
   * Whether this host's own wake pass continues a due run: a server's continuation scheduler
   * unless it runs with `--no-wake`; never a CLI process. Host-owned: core never reads host
   * configuration for it.
   */
  wakesRuns: boolean;
}

/**
 * Who continues a run whose pause was answered. The host says whether it wakes runs
 * (`AnswerDeps.wakesRuns`); the run says whether a continuation host may take it up.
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
  if (continues && deps.wakesRuns) return { kind: 'scheduled' };
  const resumeCommand = spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId);
  if (!continues) return { kind: 'not_continuable', resumeCommand };
  // Read only here: the waker list reads the install config, which no other answer needs.
  return { kind: 'not_scheduled', wakeWith: await installWakerCommands(), resumeCommand };
}
