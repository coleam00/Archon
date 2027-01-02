/**
 * What `archon update` prints: the report of an update, and its text form. `--json` prints the
 * same object; nothing stores it.
 */
import { UPGRADING_URL, type UpgradingPage } from '@archon/paths/upgrading-pages';

export type StepStatus = 'done' | 'failed' | 'skipped' | 'planned';

export interface Step {
  name: string;
  status: StepStatus;
  summary: string;
  /** The tail of a command's output, kept as evidence; never parsed. */
  output?: string;
}

/**
 * A command the report tells an operator to run: the argv the update runs it with, and the
 * directory it runs in. The directory is required: the CLI reads its project's settings,
 * `DATABASE_URL` included, from where it runs, so a command pasted elsewhere could act on
 * another install. `cmdlet` marks a PowerShell cmdlet step (the rollback's `Move-Item`),
 * which runs without the call operator and fails without an exit code.
 */
export interface Command {
  argv: string[];
  cwd: string;
  kind?: 'cmdlet';
}

/**
 * What is left to do once the code changed and the update stopped: `retry` finishes the
 * update, `back` returns to the code before it, or null when the install kind keeps no way
 * back. Each is one ordered operation that stops at its first failure, and the message shows
 * exactly these.
 */
export interface Recovery {
  retry: Command[];
  back: Command[] | null;
}

export interface InstallHold {
  setBy: string;
  setAt: string;
  /** This set of the hold; null for one an older binary set. Tells one set from a later one. */
  setId: string | null;
}

/**
 * What keeps the code it loaded after the update; the update names it and never stops it.
 * `serve` is the server this home records. `hand-started` is every other archon process an
 * operator started, such as `workflow wake --watch`: nothing records each of them, so the
 * report always names them as a class.
 */
export type Restart = { kind: 'serve'; pid: number; port: number } | { kind: 'hand-started' };

/**
 * The upgrading pages of the releases an update crosses, oldest first; empty when it crosses
 * none. `unavailable` when they could not be looked up, which does not stop the update.
 */
export type CrossedPages =
  { status: 'read'; pages: UpgradingPage[] } | { status: 'unavailable'; reason: string };

export interface ReportBase {
  ok: boolean;
  dryRun: boolean;
  /** What the install ran before: the checkout's commit, or the version of the binary or the image. */
  from: string;
  /**
   * The commit or version the install is moved to, null when the target did not resolve. In the
   * first call on Docker, the latest release for an image published as one, else null.
   */
  target: string | null;
  /** `--ref`, the upstream of the checkout's branch, or the release tag. */
  targetRef: string | null;
  /** The upgrading pages to read before this update; null when it was not looked up. */
  upgrading: CrossedPages | null;
  hold: {
    /** The install hold set before this update; it is never withdrawn here. */
    before: InstallHold | null;
    /** The hold this update set; the withdrawal recognises it by the set id `setHold` returned. */
    setByThisUpdate: InstallHold | null;
    withdrawnByThisUpdate: boolean;
  };
  steps: Step[];
  /**
   * Set when the update stopped after the code changed, or when a Homebrew install is already
   * at the target under a hold (an earlier update may be unfinished); null otherwise.
   */
  recovery: Recovery | null;
  /** What the operator restarts by hand: the engine has no supported restart for these. */
  restart: Restart[];
  message: string;
}

export interface SourceReport extends ReportBase {
  installKind: 'source';
  checkout: string;
}

export interface ReleaseReport extends ReportBase {
  installKind: 'quick-installer';
  /** The executable the update replaces. */
  executable: string;
  /** Where the old binary is kept, once the swap replaced it; null before. */
  previous: string | null;
}

export interface HomebrewReport extends ReportBase {
  installKind: 'homebrew';
  /** `<prefix>/bin/archon`, the link `brew upgrade` repoints. */
  executable: string;
  /** The formula brew upgrades, by its full name. */
  formula: string;
}

/** One of the two calls `archon update` takes on Docker, with the image change between them. */
export interface DockerReport extends ReportBase {
  installKind: 'docker';
  /**
   * What the call came to: `prepared` (held, drained and backed up: replace the image),
   * `unchanged` (prepared before, and the image is still the same), `finished` (checked on the
   * new image), `stopped`, `current` (already at the latest release) or `planned` (a dry run).
   */
  stage: 'prepared' | 'unchanged' | 'finished' | 'stopped' | 'current' | 'planned';
  /** The backup in the container, once one was taken. */
  backup: string | null;
  /** What to run next, on the host; the image commands are one per way to run the image. */
  next: string[];
}

export type UpdateReport = SourceReport | ReleaseReport | HomebrewReport | DockerReport;

function restartLine(restart: Restart): string {
  return restart.kind === 'serve'
    ? `archon serve (pid ${restart.pid}, port ${restart.port}) keeps the code it loaded: restart it with whatever supervises it.`
    : 'archon processes you started by hand, such as `workflow wake --watch` or `workflow attention --watch`, keep the code they loaded: restart them.';
}

/** The pages as text, the same wherever the update names them; no lines when there is nothing to say. */
export function upgradingLines(upgrading: CrossedPages | null): string[] {
  if (upgrading === null) return [];
  if (upgrading.status === 'unavailable')
    return [
      `Could not look up the upgrading pages this update crosses (${upgrading.reason}). ${UPGRADING_URL} lists them.`,
    ];
  if (upgrading.pages.length === 0) return [];
  return [
    'This update crosses releases with an upgrading page. Read each page before updating, oldest first:',
    ...upgrading.pages.map(({ version, url }) => `  ${version}  ${url}`),
  ];
}

/** What the update is of, as the report's first line names it. */
function subjectOf(report: UpdateReport): string {
  if (report.installKind === 'source') return report.checkout;
  return report.installKind === 'docker' ? 'a Docker install' : report.executable;
}

export function renderResult(result: UpdateReport): string {
  const mark: Record<StepStatus, string> = {
    done: 'ok',
    failed: 'FAILED',
    skipped: 'skipped',
    planned: 'plan',
  };
  const lines = [
    `Archon update of ${subjectOf(result)}${result.dryRun ? ' (dry run)' : ''}`,
    ...upgradingLines(result.upgrading),
  ];
  for (const entry of result.steps) {
    lines.push(`  ${mark[entry.status].padEnd(8)}${entry.name}: ${entry.summary}`);
    if (entry.status === 'failed' && entry.output)
      lines.push(...entry.output.split('\n').map(line => `            ${line}`));
  }
  for (const restart of result.restart) lines.push(`  restart ${restartLine(restart)}`);
  lines.push(result.message);
  if (result.installKind === 'docker' && result.next.length > 0)
    lines.push('Next, on the host:', ...result.next.map(line => `  ${line}`));
  return lines.join('\n');
}
