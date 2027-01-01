/**
 * The checkout one agent node, or one `loop:` iteration, works in across its attempts. It is
 * noted before the first attempt. Between a failed attempt and its retry, what the attempt left
 * is saved on a branch and the checkout put back, or it stays as it is and the run says why.
 * After an attempt that ended its turn and only missed its answer's format it always stays: the
 * work is done, and later retries go back to it.
 * Local branches that appeared meanwhile are only named to the next attempt: worktrees share
 * them, so Archon cannot tell who made one.
 *
 * No save, no reset: every check that cannot be answered keeps the checkout.
 */
import { randomUUID } from 'node:crypto';
import {
  attemptPushed,
  failureReason,
  putCheckoutBack,
  readCheckoutState,
  readLocalBranches,
  sameCheckout,
  saveCheckoutState,
  type CheckoutRead,
  type CheckoutState,
  type LocalBranch,
} from '@archon/git/checkout-state';
import { toWorktreePath, type WorktreePath } from '@archon/git';
import type { ExecutionContext, TurnProcesses } from '@archon/provider-contract';
import { logNotice } from '../logger';
import { readOwnedWorktree, type WorkflowRun } from '../schemas/workflow-run';
import { checkoutSnapshotExcludes } from './checkout-guard';
import { getLog } from './log';
import type { RunLayersContext } from './run-context';

/**
 * Whether a step's checkout may be put back. `own`: the run made this worktree and holds it
 * alone, so only a step beside this one (`besideOthers`) can still be in the way; a step's own
 * copy is such a worktree with nothing beside it. `shared`:
 * something else may work in it. Anything else, such as a checkout in place, a worktree another
 * run made or a container, is `not_made_for_run`.
 */
export type CheckoutHold = 'own' | 'shared' | 'not_made_for_run';

/**
 * The run made its worktree when its row carries the creation proof, which a resume keeps. An
 * environment id alone does not say so: a worktree handed on from another run has one too.
 */
export function runCheckoutHold(
  workflowRun: WorkflowRun,
  exclusive: boolean,
  execContext: ExecutionContext
): CheckoutHold {
  if (execContext.kind !== 'host' || readOwnedWorktree(workflowRun.metadata) === undefined)
    return 'not_made_for_run';
  return exclusive ? 'own' : 'shared';
}

/** The hold of a step that always runs beside others: only ever narrower. */
export function sharedHold(hold: CheckoutHold | undefined): CheckoutHold | undefined {
  return hold === 'own' ? 'shared' : hold;
}

/** What happened to the checkout between two attempts; the retry's event records it. */
export type CheckoutRecovery =
  | { outcome: 'unchanged' }
  | { outcome: 'put_back'; branch: string }
  | {
      outcome: 'kept';
      /** A stable code. */
      reason: string;
      /** The reason as a clause. */
      detail: string;
      /** Set when the work was saved and only putting the checkout back failed. */
      branch?: string;
    };
type Kept = Extract<CheckoutRecovery, { outcome: 'kept' }>;

const kept = (reason: string, detail: string, branch?: string): Kept => ({
  outcome: 'kept',
  reason,
  detail,
  ...(branch === undefined ? {} : { branch }),
});
const shared = kept('shared', 'another step or run may work in the same folder');
const gitFailed = (error: unknown): Kept =>
  kept('git_failed', `Git could not read it (${failureReason(error)})`);
const answerMissed = kept(
  'answer_missed_format',
  'the attempt ended its turn, and only its answer did not fit the format'
);
const RECOVERY_PREFIX = 'archon/recovered/';
const MAX_STEP_IN_BRANCH = 60;

type CheckoutContext = Pick<
  RunLayersContext,
  | 'artifactsDir'
  | 'besideOthers'
  | 'checkoutHold'
  | 'config'
  | 'cwd'
  | 'logDir'
  | 'stateDir'
  | 'workflowRun'
>;

export class AttemptCheckout {
  /** Of every attempt whose processes were not yet seen to be gone. */
  private processes: TurnProcesses[] = [];
  /** The recovery branches of this step's attempts. */
  private readonly savedOn: string[] = [];
  /** Local branches that were not there before the first attempt, as of the last retry. */
  private newBranches: string[] = [];
  private last: CheckoutRecovery | undefined;
  private missed = false;

  private constructor(
    private readonly ctx: CheckoutContext,
    private readonly step: string,
    private readonly path: WorktreePath,
    /** What a retry goes back to: the checkout before the first attempt, or after the last one that missed its format. */
    private base: CheckoutRead | Kept,
    /** The local branches before the first attempt; undefined when they were not read. */
    private readonly branchesBefore?: ReadonlySet<string>
  ) {}

  /** Note the checkout before a step's first attempt. Never throws: a failed read keeps it. */
  static async note(ctx: CheckoutContext, step: string): Promise<AttemptCheckout> {
    const path = toWorktreePath(ctx.cwd);
    const noted = (base: Kept): AttemptCheckout => new AttemptCheckout(ctx, step, path, base);
    if (ctx.checkoutHold === 'shared') return noted(shared);
    if (ctx.checkoutHold !== 'own')
      return noted(kept('not_made_for_run', 'Archon did not make this folder for this run'));
    const [base, branches] = await Promise.all([readBase(ctx, path), localBranches(path, step)]);
    const before = branches && new Set(branches.map(branch => branch.name));
    return new AttemptCheckout(ctx, step, path, base, before);
  }

  /** Whether an earlier attempt of the step missed its answer's format. */
  get missedFormat(): boolean {
    return this.missed;
  }

  /** Given to every provider call of the step, so its processes can be asked for. */
  readonly onProcesses = (processes: TurnProcesses): void => {
    this.processes.push(processes);
  };

  /**
   * Act between a failed attempt and its retry. Throws only when the checkout was left between
   * two states: no attempt may start there.
   */
  async recover({ missedFormat }: { missedFormat: boolean }): Promise<CheckoutRecovery> {
    const recovery = missedFormat ? await this.keepFinishedWork() : await this.decide();
    this.last = recovery;
    this.newBranches = await this.findNewBranches();
    const { workflowRun, logDir } = this.ctx;
    getLog().info({ step: this.step, ...recovery }, 'dag.attempt_checkout_recovery');
    const summary = recoverySummary(recovery);
    if (summary !== undefined)
      await logNotice(logDir, workflowRun.id, `\`${this.step}\` is tried again. ${summary}`);
    return recovery;
  }

  /** What the next attempt is told about the ones before it; undefined for the first. */
  notice(): string | undefined {
    if (this.last === undefined) return undefined;
    return [
      '--- EARLIER ATTEMPT ---',
      ...(this.missed
        ? [
            `What an earlier attempt of this step did is still in this folder: ${answerMissed.detail}. Look at that work before you repeat any of it.`,
          ]
        : []),
      ...(this.last === answerMissed
        ? []
        : [
            `${this.missed ? 'A later' : 'An earlier'} attempt of this step did not finish with a usable result.`,
            this.last.outcome === 'kept'
              ? `Its changes may still be in this folder: ${this.last.detail}.`
              : 'This checkout is as it was before that attempt, except for files Git ignores.',
          ]),
      ...(this.savedOn.length === 0
        ? []
        : [
            `What earlier attempts committed and left open is saved on ${this.savedOn.map(name => `\`${name}\``).join(' and ')} (local). Look at it and decide yourself whether to use any of it.`,
          ]),
      ...(this.newBranches.length === 0
        ? []
        : [
            `These local branches appeared since the first attempt started, and an earlier attempt may have made them: ${this.newBranches.map(name => `\`${name}\``).join(', ')}. Archon left them as they are, with their commits. Creating a branch with one of these names fails because it exists. Look at what is on it before you continue on it or replace it, since its commits may be nowhere else, or use another name.`,
          ]),
    ].join('\n');
  }

  /** The step ended and asks no more about its attempts' processes. */
  release(): void {
    for (const processes of this.processes.splice(0)) processes.release();
  }

  /** Its processes stay listed: one may still write here when a later attempt is cut off. */
  private async keepFinishedWork(): Promise<Kept> {
    this.missed = true;
    if (!('outcome' in this.base)) this.base = await readBase(this.ctx, this.path);
    return answerMissed;
  }

  private async findNewBranches(): Promise<string[]> {
    const before = this.branchesBefore;
    if (before === undefined) return [];
    const now = (await localBranches(this.path, this.step)) ?? [];
    return now
      .filter(
        ({ name, elsewhere }) =>
          !elsewhere && !before.has(name) && !name.startsWith(RECOVERY_PREFIX)
      )
      .map(branch => branch.name);
  }

  private async decide(): Promise<CheckoutRecovery> {
    const { base, path } = this;
    if ('outcome' in base) return base;
    if (this.ctx.besideOthers?.() === true) return shared;
    if (base.kind === 'unrestorable')
      return kept(base.code, `before the attempt started, ${base.detail}`);
    const reported = this.processes.length > 0;
    const busy = await this.stillRunning();
    if (busy !== undefined) return busy;
    let now: CheckoutRead;
    try {
      now = await readCheckoutState(path, {
        exclude: checkoutSnapshotExcludes(this.ctx),
        since: base.state,
      });
      if (now.kind === 'unrestorable') return kept(now.code, now.detail);
      if (sameCheckout(now.state, base.state)) return { outcome: 'unchanged' };
      if (!reported)
        return kept('processes_unknown', 'the provider does not say which processes it started');
      const pushed = await this.pushed(base.state, now.state);
      if (pushed !== undefined) return pushed;
    } catch (error) {
      return gitFailed(error);
    }
    return this.saveAndPutBack(base.state, now.state);
  }

  /**
   * Why a process of this or an earlier attempt may still work in the folder; undefined when
   * none does. An attempt is asked about again at the next retry until its processes are gone.
   */
  private async stillRunning(): Promise<Kept | undefined> {
    const asked = this.processes.splice(0);
    const answers = await Promise.allSettled(asked.map(one => one.running()));
    const pids = new Set<number>();
    let unknown = false;
    for (const [i, answer] of answers.entries()) {
      if (answer.status === 'fulfilled' && answer.value.length === 0) {
        asked[i].release();
        continue;
      }
      this.processes.push(asked[i]);
      if (answer.status === 'fulfilled') for (const pid of answer.value) pids.add(pid);
      else {
        unknown = true;
        getLog().warn({ err: answer.reason, step: this.step }, 'dag.attempt_processes_unknown');
      }
    }
    if (pids.size > 0)
      return kept(
        'processes_running',
        `an attempt left processes running (${[...pids].join(', ')})`
      );
    return unknown
      ? kept('processes_unknown', 'Archon could not tell whether an attempt left processes running')
      : undefined;
  }

  private async pushed(base: CheckoutState, now: CheckoutState): Promise<Kept | undefined> {
    const env = { ...process.env, ...this.ctx.config.envVars };
    const answer = await attemptPushed(this.path, base, now, env);
    if (answer.pushed === false) return undefined;
    return answer.pushed === 'unknown'
      ? kept(
          'push_unknown',
          `the remote \`${answer.remote}\` could not be asked for pushed commits`
        )
      : kept('pushed', 'the attempt already pushed commits');
  }

  private async saveAndPutBack(base: CheckoutState, now: CheckoutState): Promise<CheckoutRecovery> {
    const step = this.step.replaceAll(/[^A-Za-z0-9_-]/g, '-').slice(0, MAX_STEP_IN_BRANCH);
    const branch = `${RECOVERY_PREFIX}${this.ctx.workflowRun.id.slice(0, 8)}-${step}-${randomUUID().slice(0, 8)}`;
    try {
      await saveCheckoutState(this.path, now, branch);
    } catch (error) {
      return kept('save_failed', `its work could not be saved (${failureReason(error)})`);
    }
    this.savedOn.push(branch);
    try {
      const result = await putCheckoutBack(
        this.path,
        now,
        base,
        checkoutSnapshotExcludes(this.ctx)
      );
      return result.put
        ? { outcome: 'put_back', branch }
        : kept('not_put_back', `it could not be put back (${result.reason})`, branch);
    } catch (error) {
      throw new Error(
        `${(error as Error).message} The attempt's work is saved on branch ${branch}.`,
        { cause: error }
      );
    }
  }
}

/** A prompt followed by the {@link AttemptCheckout.notice} of a retry. */
export function withNotice(prompt: string, notice: string | undefined): string {
  return notice === undefined ? prompt : `${prompt}\n\n${notice}`;
}

/** Never throws: a failed read keeps the checkout at every later retry. */
function readBase(ctx: CheckoutContext, path: WorktreePath): Promise<CheckoutRead | Kept> {
  return readCheckoutState(path, { exclude: checkoutSnapshotExcludes(ctx) }).catch(gitFailed);
}

/** Undefined when Git cannot list them: the next attempt is then told of none. */
async function localBranches(path: WorktreePath, step: string): Promise<LocalBranch[] | undefined> {
  try {
    return await readLocalBranches(path);
  } catch (err) {
    getLog().warn({ err, step }, 'dag.attempt_branches_unknown');
    return undefined;
  }
}

/** What the run says about the checkout; undefined when there is nothing to say. */
export function recoverySummary(recovery: CheckoutRecovery): string | undefined {
  switch (recovery.outcome) {
    case 'unchanged':
      return undefined;
    case 'put_back':
      return `The attempt's work is saved on branch \`${recovery.branch}\`, and the checkout is back as it was before.`;
    case 'kept':
      return `The checkout stays as the attempt left it: ${recovery.detail}.${recovery.branch === undefined ? '' : ` The work is also saved on branch \`${recovery.branch}\`.`}`;
  }
}
