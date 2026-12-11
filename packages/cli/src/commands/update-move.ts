/**
 * What one kind of install changes in `archon update`. The update's sequence (preflight,
 * hold, drain, backup, checks, wake restart, lift) is the same for every kind it updates and
 * lives in `Update`; a `Move` is the part that differs: how the install's code is read,
 * prepared and replaced. A source checkout fast-forwards (`CheckoutMove`); a quick-installer
 * binary is swapped for a verified release (`ReleaseMove`).
 */
import type { CommandResult } from './update';
import type { Step, StepStatus } from './update-report';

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

/** A word as the platform's shell reads it: PowerShell on Windows, sh elsewhere. */
function shellWord(word: string, platform: NodeJS.Platform): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return platform === 'win32'
    ? `'${word.replaceAll("'", "''")}'`
    : `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * One command line from the argv a step runs, for an operator to paste: each word quoted
 * for the platform's shell, run in `cwd` when one is given. The update renders every
 * command it tells an operator to run through this, from the same argv it executes.
 */
export function shellCommand(argv: string[], platform: NodeJS.Platform, cwd?: string): string {
  const [program = '', ...args] = argv.map(word => shellWord(word, platform));
  // PowerShell runs a quoted program only through its call operator.
  const run = [
    platform === 'win32' && program !== argv[0] ? `& ${program}` : program,
    ...args,
  ].join(' ');
  if (cwd === undefined) return run;
  // A directory that cannot be entered stops the command before it runs: `-ErrorAction Stop`
  // ends the PowerShell line, so `Pop-Location` runs only after a push that succeeded.
  return platform === 'win32'
    ? `Push-Location -LiteralPath ${shellWord(cwd, platform)} -ErrorAction Stop; try { ${run} } finally { Pop-Location }`
    : `(cd ${shellWord(cwd, platform)} && ${run})`;
}

/**
 * Commands for an operator to paste, one per line: a command's own `;` (PowerShell's
 * `Push-Location`) or a path's `.` never runs into the prose around it.
 */
export function commandLines(commands: readonly string[]): string {
  return `${commands.map(command => `\n  ${command}`).join('')}\n`;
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
  /** The step that changes the install's code; once it passed, stopping leaves new code. */
  readonly changeStep: string;
  /** What the update changes, as a stop message names it: "The checkout". */
  readonly subject: string;
  /**
   * A command of the CLI being updated, as the report tells an operator to run it: the argv
   * the update runs it with (`UpdateDeps.archon`: Bun and the checkout's `cli.ts`, or the
   * executable's own path), quoted for the platform's shell. `cwd` is named when the command
   * must run somewhere else than where the update ran.
   */
  command(args: string[], cwd?: string): string;
  /** Local reads, no network: sets `report.from`, or refuses an install it cannot change. */
  inspect(): Promise<void>;
  /** Reads only: sets `report.target` and `report.targetRef`; equal to `from` means there. */
  resolve(): Promise<void>;
  /** Reads only, once there is something to move: refuses what would stop the move itself. */
  ready(): Promise<void>;
  /** Preflight's lines about the move. */
  describe(): string[];
  /** The dry run's steps: those before the hold, and those that change the code. */
  planned(): { prepare: Planned[]; apply: Planned[] };
  /** Work that must pass before the hold; it changes nothing the install runs. */
  prepare(): Promise<void>;
  /** Change the code; returns when the new code is in place. */
  apply(): Promise<Date>;
  /** Checks of the move's own, after doctor and the trigger check. */
  checks(): Check[];
  /** The move's own steps that did not pass, as an operator runs them by hand. */
  handSteps(): string[];
  /** The stop message once the code changed: where it is, and what is left to run. */
  stoppedAfterChange(remaining: string[], holdNote: string): string;
  /** The message of an update that passed every step. */
  updated(): string;
  /** Remove what `prepare` left; runs however the update ends. */
  discard(): Promise<void>;
}
