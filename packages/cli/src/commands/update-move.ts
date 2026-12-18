/**
 * What one kind of install changes in `archon update`. The update's sequence (preflight,
 * hold, drain, backup, checks, wake restart, withdraw) is the same for every kind it updates and
 * lives in `Update`; a `Move` is the part that differs: how the install's code is read,
 * prepared and replaced. A source checkout fast-forwards (`CheckoutMove`); a quick-installer
 * binary is swapped for a verified release (`ReleaseMove`).
 *
 * A move hands the update structured `Command`s, the argv and directory it runs; the update
 * shows every command an operator is told to run through `showOperation`, the one renderer.
 */
import { shellWord } from '@archon/workflows/shell-word';
import type { CommandResult } from './update';
import type { Command, Step, StepStatus } from './update-report';

/** Thrown to end the update at a step; the report records it. */
export class StepFailure extends Error {}

/** The report's steps: each step records itself, and a failed one throws `StepFailure`. */
export class Steps {
  constructor(private readonly report: { steps: Step[] }) {}

  record(name: string, status: StepStatus, summary: string, output?: string): void {
    this.report.steps.push({ name, status, summary, ...(output ? { output } : {}) });
  }

  fail(name: string, summary: string, output?: string): never {
    this.record(name, 'failed', summary, output);
    throw new StepFailure(summary);
  }

  /** Whether a step of that name (and summary, when given) passed. */
  passed(name: string, summary?: string): boolean {
    return this.report.steps.some(
      step =>
        step.name === name &&
        step.status === 'done' &&
        (summary === undefined || step.summary === summary)
    );
  }
}

const OUTPUT_TAIL_LINES = 40;
// A `--json` check prints its report on one line, so lines alone do not bound the tail.
const OUTPUT_TAIL_CHARS = 4000;

export function tail(result: CommandResult): string {
  const text = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
  return text.split('\n').slice(-OUTPUT_TAIL_LINES).join('\n').slice(-OUTPUT_TAIL_CHARS);
}

export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A PowerShell string literal: single quotes, in which only `'` needs escaping. */
export function powershellString(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

/**
 * A word as PowerShell reads it inside the update's script block. This is not the shared
 * `shellWord`'s Windows rule, which must also suit cmd: the block is PowerShell only, so a
 * single-quoted literal keeps `$` and the backtick from expanding. PowerShell reads a comma
 * as an array and a leading `@` as splatting, so those words are quoted too.
 */
function powershellWord(word: string): string {
  return /^[A-Za-z0-9_+=:./-][A-Za-z0-9_@+=:./-]*$/.test(word) ? word : powershellString(word);
}

/** A command as PowerShell runs it: a cmdlet as is, anything else through the call operator. */
function powershellCommand({ argv, kind }: Command): string {
  const words = argv.map(word => powershellWord(word)).join(' ');
  return kind === 'cmdlet' ? words : `& ${words}`;
}

/**
 * One step of a PowerShell block. A cmdlet's error stops the block under
 * `$ErrorActionPreference = 'Stop'`; a native command only sets `$LASTEXITCODE`, so the step
 * throws when it is not 0.
 */
function powershellStep(step: Command): string {
  const run =
    step.kind === 'cmdlet'
      ? powershellCommand(step)
      : `${powershellCommand(step)}; if ($LASTEXITCODE -ne 0) { throw (${powershellString(`${step.argv[0] ?? ''} exited `)} + $LASTEXITCODE) }`;
  return `Push-Location -LiteralPath ${powershellWord(step.cwd)}; try { ${run} } finally { Pop-Location }`;
}

/**
 * The one way the update shows commands to an operator: an ordered operation, as text that
 * runs every step in order and stops at the first that fails. sh joins the steps with `&&`,
 * which stops a pasted chain, with the failing step's status, without closing an interactive
 * shell as `set -e` would. PowerShell 5.1 has no `&&`, so it gets a script block that stops
 * on a cmdlet's error and on a native command's nonzero exit. Every step runs in its own
 * directory, wherever the text is pasted.
 */
export function showOperation(
  operation: readonly Command[],
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== 'win32')
    return operation
      .map(
        ({ argv, cwd }) =>
          `(cd ${shellWord(cwd, platform)} && ${argv.map(word => shellWord(word, platform)).join(' ')})`
      )
      .join(' &&\n  ');
  return [
    '& {',
    "  $ErrorActionPreference = 'Stop'",
    ...operation.map(step => `  ${powershellStep(step)}`),
    '}',
  ].join('\n');
}

/** A step the dry run plans, or a check, with the command it runs and where. */
export interface Planned {
  name: string;
  summary: string;
}

export interface Check extends Planned {
  args: string[];
  cwd: string;
}

export interface Move {
  /**
   * Whether an install already at the target can still hold an unfinished update: brew can
   * relink archon and then fail, so the next run finds it current with its recovery not run.
   * When true, an install at the target under a hold is reported with that recovery, not as
   * done. A checkout or a swapped binary is at the target only once its move passed.
   */
  readonly unfinishedAtTarget: boolean;
  /** What the update changes, as a stop message names it: "The checkout". */
  readonly subject: string;
  /**
   * A command of the CLI being updated, with the argv the update runs it with
   * (`UpdateDeps.archon`: Bun and the checkout's `cli.ts`, or the executable's own path), in
   * `cwd`. `showOperation` is what shows it to an operator.
   */
  command(args: string[], cwd: string): Command;
  /** Local reads, no network: sets `report.from`, or refuses an install it cannot change. */
  inspect(): Promise<void>;
  /**
   * Changes nothing the install runs: sets `report.target` and `report.targetRef`; equal to
   * `from` means there.
   */
  resolve(): Promise<void>;
  /** Reads only, once there is something to move: refuses what would stop the move itself. */
  ready(): Promise<void>;
  /** Preflight's lines about the move. */
  describe(): string[];
  /** The dry run's steps: those before the hold, and those that change the code. */
  planned(): { prepare: Planned[]; apply: Planned[] };
  /** Work that must pass before the hold; it changes nothing the install runs. */
  prepare(): Promise<void>;
  /**
   * Change the code; returns when the new code is in place. Whether a stop left new code is
   * read from the installed revision, not from which of its steps passed.
   */
  apply(): Promise<Date>;
  /** Checks of the move's own, after doctor and the trigger check. */
  checks(): Check[];
  /** The move's own steps that did not pass, as the update ran them. */
  handSteps(): Command[];
  /** Once the code changed and the update stopped: where the install is now, as a sentence. */
  subjectAfterChange(): string;
  /** How to return to the code before the change, and what it is; null when there is no way back. */
  back(): { to: string; steps: Command[] } | null;
  /** The message of an update that passed every step. */
  updated(): string;
  /** Remove what `prepare` left; runs however the update ends. */
  discard(): Promise<void>;
}
