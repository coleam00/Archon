/**
 * Why a resume did not continue its run, as an operator reads it: the refusals the `runResume`
 * entry (`./run-operations`) and each surface's `continueRun` return. The engine decides them
 * as `ResumeRefusal` (`./workflow/resume-refusal`); {@link resumeStateRefusal} is the one
 * projection to this shape. A surface that continues a run in another process (the CLI's
 * detached owner) carries its outcome across with {@link runContinuationSchema}.
 *
 * `final` ({@link FINAL}) is `false` when the refusal clears on its own, as a busy resource, a
 * held item, a full run limit, a lost claim or a live owner does once that work ends, or, as for a
 * hold, a missing connection or login or an unlinked worktree, once something outside the run changes.
 */
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { holdSchema } from '@archon/workflows/schemas/hold';
import { workflowRequirementSchema } from '@archon/workflows/schemas/workflow';
import type { RunRecord } from '@archon/workflows/schemas/restart-from';
import { resumeRefusedStateSchema, startAgainAdvice } from '@archon/workflows/store';
import { z } from 'zod';
import type { DeclaredRefusal } from './operation';
import type { ContinuationAdmission } from '../workflows/continuation-resume';
import type { ResumeRefusal } from './workflow/resume-refusal';

const FINAL =
  'True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host';

const refused = <Code extends string, Final extends boolean>(code: Code, final: Final) => ({
  code: z.literal(code),
  message: z.string(),
  final: z.literal(final).describe(FINAL),
});

export const runResumeStateRefusalSchema = z.discriminatedUnion('code', [
  z.object({ ...refused('not_resumable', true), restartCommand: z.string().optional() }),
  z.object(refused('awaiting_answer', true)),
  z.object(refused('live_owner', false)),
  z.object(refused('owner_unreachable', false)),
  z.object(refused('already_continuing', false)),
  z.object({
    ...refused('resource_busy', false),
    holderRunId: z.string().optional(),
    state: resumeRefusedStateSchema,
  }),
  z.object({ ...refused('item_held', false), holderRunId: z.string() }),
  z.object({ ...refused('checkout_held', false), holderRunId: z.string() }),
  z.object(refused('run_limit_full', false)),
  z.object({ ...refused('held', false), holds: z.array(holdSchema) }),
  z.object(refused('run_files_retired', true)),
  z.object({
    code: z.literal('checkout_released'),
    message: z.string(),
    final: z.boolean().describe(FINAL),
    gone: z.boolean(),
    restartCommand: z.string().optional(),
  }),
  z.object({
    ...refused('checkout_missing', true),
    path: z.string(),
    restartCommand: z.string().optional(),
  }),
  z.object(refused('checkout_unlinked', false)),
  z.object(refused('checkout_unverified', false)),
  z.object(refused('ai_not_ready', false)),
  z.object(refused('workflow_not_loadable', true)),
  z.object({ ...refused('source_unavailable', true), restartCommand: z.string().optional() }),
  z.object({ ...refused('other_home', true), host: z.string().optional() }),
  z.object(refused('source_home_unknown', true)),
  z.object({
    ...refused('requirement_unmet', false),
    requirement: workflowRequirementSchema,
    runAsUserId: z.string(),
  }),
  z.object({ ...refused('rerun_refused', true), step: z.string() }),
  z.object({ ...refused('not_continuable_here', true), reason: z.string() }),
]);
export type RunResumeStateRefusal = z.infer<typeof runResumeStateRefusalSchema>;

export const runResumeStateRefusals = {
  not_resumable: {
    kind: 'conflict',
    meaning:
      "The run's status or record does not allow a resume. restartCommand, when present, starts the run again from its record.",
  },
  awaiting_answer: {
    kind: 'conflict',
    meaning:
      'The run is paused at a question that needs an answer. Answer it instead of resuming the run.',
  },
  live_owner: {
    kind: 'conflict',
    meaning:
      'A process on this host still holds the run: it executes it, is pausing or ending it, or is another resume of it. Resume again once that process lets the run go.',
  },
  owner_unreachable: {
    kind: 'conflict',
    meaning:
      "The run's process is on another host, runs as another user or could not be reached, so it may still be running. The message says what to do.",
  },
  already_continuing: {
    kind: 'conflict',
    meaning: 'Another process claimed the run first and is continuing it.',
  },
  resource_busy: {
    kind: 'conflict',
    meaning:
      "The run's resource is full, or a queued start has priority on it. holderRunId names the run that holds it, when one does. state says what the run stays as: waiting keeps its place and continues by itself once there is room.",
  },
  item_held: {
    kind: 'conflict',
    meaning:
      "Another run of the same workflow, which holderRunId names, holds the run's item. Resume again once that run lets it go.",
  },
  checkout_held: {
    kind: 'conflict',
    meaning:
      "Another run, which holderRunId names, took the run's checkout after it failed. Resume again once that run ends.",
  },
  run_limit_full: {
    kind: 'conflict',
    meaning: "The install's run limit is full. Resume again once another run ends.",
  },
  held: {
    kind: 'conflict',
    meaning:
      'Holds keep the failed run from starting its work again. holds lists each one; withdraw them, or allow the project or item through.',
  },
  run_files_retired: {
    kind: 'conflict',
    meaning:
      "Retention removed the run's workflow source, artifacts and log, so it cannot be resumed. A restart needs only its record.",
  },
  checkout_released: {
    kind: 'conflict',
    meaning:
      "The run's worktree or container was removed (gone is true), or its worktree is being removed (gone is false), and a resume can work again only if that removal fails. restartCommand, when present, starts the run, or its parent, again once it has ended; message says what else does.",
  },
  checkout_missing: {
    kind: 'conflict',
    meaning:
      "The run's working path, which path names, does not exist on this host. restartCommand, when present, starts the run, or its parent, again once it has ended; message says what else does.",
  },
  checkout_unlinked: {
    kind: 'conflict',
    meaning:
      "Git does not link the run's worktree to the project's repository: the project's folder moved, the link broke, or the project points at another clone. The run is unchanged. message says how to repair it; then resume again.",
  },
  checkout_unverified: {
    kind: 'conflict',
    meaning:
      "Whether the run's worktree belongs to the project's repository could not be checked, as when git timed out. The run is unchanged. message gives the cause; resume again.",
  },
  ai_not_ready: {
    kind: 'conflict',
    meaning:
      "The run's AI configuration cannot be used, or a login it needs is missing. The run is unchanged. message gives the cause; resume again once it is repaired.",
  },
  workflow_not_loadable: {
    kind: 'conflict',
    meaning:
      'The run started from a workflow file this version of Archon no longer loads, as after an upgrade that removed a form it uses. The run is unchanged. message gives the load error; abandon the run, change the workflow and start it again.',
  },
  source_unavailable: {
    kind: 'conflict',
    meaning:
      "The run's stored workflow source is gone or cannot be used, so the run cannot be resumed. A paused or running run is now failed. restartCommand, when present, starts it again.",
  },
  other_home: {
    kind: 'conflict',
    meaning:
      'The run belongs to another Archon home on the same database, which has its workflow files. The run is unchanged. host, when present, names the machine it last ran on; resume it there.',
  },
  source_home_unknown: {
    kind: 'conflict',
    meaning:
      "The run's workflow files are not on this machine, and the run, which an older version started, does not say which machine has them. The run is unchanged. Resume it on the machine that started it, or abandon it if the files are gone.",
  },
  requirement_unmet: {
    kind: 'conflict',
    meaning:
      "The run's workflow requires a connection, which requirement names, and the user the run runs as, runAsUserId, has no usable one. The run is unchanged. Resume again once that user has connected.",
  },
  rerun_refused: {
    kind: 'invalid',
    meaning:
      'rerun names a step, which step gives, that cannot be done again; message says why. The run is unchanged and can still be resumed without that step.',
  },
  not_continuable_here: {
    kind: 'conflict',
    meaning:
      'This surface cannot continue the run; reason says why. The run is unchanged. message says what to do: when the server answers this, resume the run on the host that runs it; when the CLI does, fix the cause and resume again, or start the run again.',
  },
} as const satisfies Record<RunResumeStateRefusal['code'], DeclaredRefusal>;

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
    case 'other_home':
      return {
        code: 'other_home',
        message,
        final: true,
        ...(refusal.host === undefined ? {} : { host: refusal.host }),
      };
    case 'awaiting_answer':
    case 'run_files_retired':
    case 'workflow_not_loadable':
    case 'source_home_unknown':
      return { code: refusal.kind, message, final: true };
    case 'live_owner':
    case 'owner_unreachable':
    case 'already_continuing':
    case 'run_limit_full':
    case 'checkout_unlinked':
    case 'checkout_unverified':
    case 'ai_not_ready':
      return { code: refusal.kind, message, final: false };
    case 'outcome_unknown':
      // Refuses only an automatic claim; an operator's resume is a claim by hand (`isAutomaticClaim`).
      throw new Error(`A resume by hand was refused as an automatic claim: ${message}`);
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
    case 'requirement_unmet':
      return {
        code: 'requirement_unmet',
        message,
        final: false,
        requirement: refusal.requirement,
        runAsUserId: refusal.userId,
      };
    case 'rerun_refused':
      return { code: 'rerun_refused', message, final: true, step: refusal.step };
    case 'checkout_released':
      return {
        code: 'checkout_released',
        message,
        final: refusal.gone,
        gone: refusal.gone,
        ...(refusal.restartCommand === undefined ? {} : { restartCommand: refusal.restartCommand }),
      };
    case 'checkout_missing':
      return {
        code: 'checkout_missing',
        message,
        final: true,
        path: refusal.path,
        ...(refusal.restartCommand === undefined ? {} : { restartCommand: refusal.restartCommand }),
      };
    default: {
      const unhandled: never = refusal;
      throw new Error(`resumeStateRefusal: unhandled refusal ${JSON.stringify(unhandled)}`);
    }
  }
}

/** The server's refusal of run `runId`, which it cannot continue, for `reason`. */
export const notContinuableOnServer = (runId: string, reason: string): RunResumeStateRefusal =>
  notContinuableHere(
    reason,
    cause =>
      `The server cannot resume run ${runId}: ${cause}. Resume it on the host that runs it ` +
      `(on the CLI: \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}\`).`
  );

/**
 * The CLI's refusal of `run`, which it cannot continue. No other surface is left to send the
 * operator to, so it names the repair and the fresh start (`parent` as `startAgainAdvice` takes
 * it).
 */
export const notContinuableOnCli = (
  run: Parameters<typeof startAgainAdvice>[0],
  parent: RunRecord | undefined,
  { reason }: Pick<Extract<ContinuationAdmission, { kind: 'unavailable' }>, 'reason'>
): RunResumeStateRefusal => {
  const { text } = startAgainAdvice(run, parent, 'If it cannot be fixed');
  return notContinuableHere(
    reason,
    cause =>
      `Run ${run.id} cannot resume: ${cause}. It stays ${run.status}. ` +
      `Once that is fixed, resume it again. ${text}.`
  );
};

/** `message` gets the reason without its full stop, which some reasons carry. */
const notContinuableHere = (
  reason: string,
  message: (cause: string) => string
): RunResumeStateRefusal => ({
  code: 'not_continuable_here',
  message: message(reason.replace(/\.$/, '')),
  final: true,
  reason,
});
