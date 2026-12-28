/**
 * Why a resume did not continue its run, as an operator reads it: the refusals the `runResume`
 * entry (`./run-operations`) and each surface's `continueRun` return. The engine decides them
 * as `ResumeRefusal` (`./workflow/resume-refusal`); {@link resumeStateRefusal} is the one
 * projection to this shape. A surface that continues a run in another process (the CLI's
 * detached owner) carries its outcome across with {@link runContinuationSchema}.
 *
 * `final` says whether resuming again can work without something else changing the run first:
 * `true` when the run must be answered, restarted from its record or abandoned instead, or
 * continued on another host; `false` when the refusal clears on its own, as a busy resource,
 * a held item, a full run limit, a lost claim or a live owner does once that work ends.
 */
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { holdSchema } from '@archon/workflows/schemas/hold';
import { resumeRefusedStateSchema } from '@archon/workflows/store';
import { z } from 'zod';
import type { ResumeRefusal } from './workflow/resume-refusal';

const refused = <Code extends string, Final extends boolean>(code: Code, final: Final) => ({
  code: z.literal(code),
  message: z.string(),
  final: z.literal(final),
});

export const runResumeStateRefusalSchema = z.discriminatedUnion('code', [
  /** The run's status or record cannot continue; `restartCommand` starts it again when it can be. */
  z.object({ ...refused('not_resumable', true), restartCommand: z.string().optional() }),
  /** The run is paused at an attention wait that needs an answer. */
  z.object(refused('awaiting_answer', true)),
  /** The process that executes the run answers on this host. */
  z.object(refused('live_owner', false)),
  /** Nobody here can tell whether the run's owner is gone: it is on another host or did not answer. */
  z.object(refused('owner_unreachable', false)),
  /** Another process claimed the run first and is executing it. */
  z.object(refused('already_continuing', false)),
  /**
   * The run's resource is full; `holderRunId` when a run holds it. `state` is what the run
   * stays as: `waiting` keeps its place as a capacity waiter, and is continued once the
   * resource has room.
   */
  z.object({
    ...refused('resource_busy', false),
    holderRunId: z.string().optional(),
    state: resumeRefusedStateSchema,
  }),
  /** Another run of the same workflow holds the run's item. */
  z.object({ ...refused('item_held', false), holderRunId: z.string() }),
  /** Another run took the run's checkout after it failed. */
  z.object({ ...refused('checkout_held', false), holderRunId: z.string() }),
  /** The install's run limit is full. */
  z.object(refused('run_limit_full', false)),
  /** Holds keep the failed run from starting its work again; `holds` are each of them. */
  z.object({ ...refused('held', false), holds: z.array(holdSchema) }),
  /** Retention retired the run's source snapshot, artifacts and log. */
  z.object(refused('run_files_retired', true)),
  /**
   * The run's worktree was removed (`gone`, final) or is being removed, which clears only if
   * that removal fails. `restartCommand` starts the run, or its parent, again.
   */
  z.object({
    code: z.literal('checkout_released'),
    message: z.string(),
    final: z.boolean(),
    gone: z.boolean(),
    restartCommand: z.string(),
  }),
  /** The run's working path does not exist on this host. */
  z.object({ ...refused('checkout_missing', true), path: z.string(), restartCommand: z.string() }),
  /** An automatic claim found a failure whose outcome is unknown; a resume by hand continues it. */
  z.object(refused('outcome_unknown', false)),
  /**
   * The run's stored workflow source (its store entry or its link to it) is gone: the resume
   * failed the run with stop reason `source_unavailable`, or found it failed.
   * `restartCommand` starts it again when it can be.
   */
  z.object({ ...refused('source_unavailable', true), restartCommand: z.string().optional() }),
  /** This surface cannot continue the run (`reason`); the message names where it can be. */
  z.object({ ...refused('not_continuable_here', true), reason: z.string() }),
]);
export type RunResumeStateRefusal = z.infer<typeof runResumeStateRefusalSchema>;

/** How a surface's continuation of an admitted resume ended: the run continues, or it was refused. */
export const runContinuationSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), refusal: runResumeStateRefusalSchema }),
]);
export type RunContinuation = z.infer<typeof runContinuationSchema>;

/**
 * The engine's refusal as an operator reads it. One case per engine kind, so a kind the engine
 * adds fails type-check here until it has its code and its `final`.
 */
export function resumeStateRefusal(refusal: ResumeRefusal): RunResumeStateRefusal {
  const { message } = refusal;
  switch (refusal.kind) {
    case 'not_resumable':
    case 'source_unavailable':
      return {
        code: refusal.kind,
        message,
        final: true,
        ...(refusal.restartCommand === undefined ? {} : { restartCommand: refusal.restartCommand }),
      };
    case 'awaiting_answer':
    case 'run_files_retired':
      return { code: refusal.kind, message, final: true };
    case 'live_owner':
    case 'owner_unreachable':
    case 'already_continuing':
    case 'run_limit_full':
    case 'outcome_unknown':
      return { code: refusal.kind, message, final: false };
    case 'resource_busy':
      return {
        code: 'resource_busy',
        message,
        final: false,
        ...(refusal.blocker.kind === 'run' ? { holderRunId: refusal.blocker.id } : {}),
        state: refusal.state,
      };
    case 'item_held':
    case 'checkout_held':
      return { code: refusal.kind, message, final: false, holderRunId: refusal.holderRunId };
    case 'held':
      return { code: 'held', message, final: false, holds: [...refusal.holds] };
    case 'checkout_released':
      return {
        code: 'checkout_released',
        message,
        final: refusal.gone,
        gone: refusal.gone,
        restartCommand: refusal.restartCommand,
      };
    case 'checkout_missing':
      return {
        code: 'checkout_missing',
        message,
        final: true,
        path: refusal.path,
        restartCommand: refusal.restartCommand,
      };
    default: {
      const unhandled: never = refusal;
      throw new Error(`resumeStateRefusal: unhandled refusal ${JSON.stringify(unhandled)}`);
    }
  }
}

/** The refusal of a surface that cannot continue run `runId`, for `reason`. */
export function notContinuableHere(runId: string, reason: string): RunResumeStateRefusal {
  return {
    code: 'not_continuable_here',
    message:
      `The server cannot resume run ${runId}: ${reason}. Resume it on the host that runs it ` +
      `(on the CLI: \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}\`).`,
    final: true,
    reason,
  };
}
