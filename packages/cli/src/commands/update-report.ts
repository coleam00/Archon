/**
 * What `archon update` prints: the report of an update of a source or quick-installer install,
 * the refusal for a Homebrew or Docker install, and their text form. `--json` prints the same
 * objects; nothing stores them.
 */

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
}

/**
 * What keeps the code it loaded after the update; the update names it and never stops it.
 * `serve` is the server this home records. `hand-started` is every other archon process an
 * operator started, such as `workflow wake --watch`: nothing records each of them, so the
 * report always names them as a class.
 */
export type Restart = { kind: 'serve'; pid: number; port: number } | { kind: 'hand-started' };

interface ReportBase {
  ok: boolean;
  dryRun: boolean;
  /** What the install ran before: the checkout's commit, or the binary's version. */
  from: string;
  /** The commit or version the install is moved to, null when the target did not resolve. */
  target: string | null;
  /** `--ref`, the upstream of the checkout's branch, or the release tag. */
  targetRef: string | null;
  hold: {
    /** The install hold set before this update; it is never lifted here. */
    before: InstallHold | null;
    /** The hold this update set; the lift recognises it by the set id `setHold` returned. */
    setByThisUpdate: InstallHold | null;
    liftedByThisUpdate: boolean;
  };
  steps: Step[];
  /** Set when the update stopped after the code changed; null otherwise. */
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

export type UpdateReport = SourceReport | ReleaseReport;

/** The install kinds `archon update` refuses. */
export type RefusedKind = 'homebrew' | 'docker';

/** A Homebrew or Docker install: nothing was read or changed. */
export interface UpdateRefusal {
  ok: false;
  installKind: RefusedKind;
  /** The commands that update this kind of install, in order. */
  instead: string[];
  message: string;
}

export type UpdateResult = UpdateReport | UpdateRefusal;

const RUNNING_WORK =
  'https://archon.diy/getting-started/updating/#update-without-breaking-running-work';

/** What to run on an install `archon update` does not update. */
export function refusal(installKind: RefusedKind): UpdateRefusal {
  const notUpdated = 'archon update updates source and quick-installer installs only.';
  switch (installKind) {
    case 'docker':
      return {
        ok: false,
        installKind,
        instead: [
          'docker compose pull && docker compose up -d   # Compose, from the directory with your docker-compose.yml',
          'docker pull ghcr.io/coleam00/archon:latest   # docker run: then remove the container and run it again with the same options',
        ],
        message: `This Archon runs in Docker; ${notUpdated} Pull the new image and recreate the container from it; a restart alone keeps the old image. A Compose deployment that builds from the repository updates as https://archon.diy/deployment/docker/#update says.`,
      };
    case 'homebrew':
      return {
        ok: false,
        installKind,
        instead: [
          'brew update',
          'brew upgrade archon',
          'archon provider add <the providers you use>',
          'archon plugin update coleam00/Archon/plugins/forge-github   # if you installed it',
        ],
        message: `Homebrew installed this Archon; ${notUpdated} Upgrade it with Homebrew, then reinstall the providers you use. To keep running work safe, first follow ${RUNNING_WORK}`,
      };
  }
}

function restartLine(restart: Restart): string {
  return restart.kind === 'serve'
    ? `archon serve (pid ${restart.pid}, port ${restart.port}) keeps the code it loaded: restart it with whatever supervises it.`
    : 'archon processes you started by hand, such as `workflow wake --watch` or `workflow attention --watch`, keep the code they loaded: restart them.';
}

export function renderResult(result: UpdateResult): string {
  if ('instead' in result)
    return [result.message, 'Run instead:', ...result.instead.map(line => `  ${line}`)].join('\n');
  const mark: Record<StepStatus, string> = {
    done: 'ok',
    failed: 'FAILED',
    skipped: 'skipped',
    planned: 'plan',
  };
  const subject = result.installKind === 'source' ? result.checkout : result.executable;
  const lines = [`Archon update of ${subject}${result.dryRun ? ' (dry run)' : ''}`];
  for (const entry of result.steps) {
    lines.push(`  ${mark[entry.status].padEnd(8)}${entry.name}: ${entry.summary}`);
    if (entry.status === 'failed' && entry.output)
      lines.push(...entry.output.split('\n').map(line => `            ${line}`));
  }
  for (const restart of result.restart) lines.push(`  restart ${restartLine(restart)}`);
  lines.push(result.message);
  return lines.join('\n');
}
