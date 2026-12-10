/**
 * What `archon update` prints: the report of an update, the refusal for any install kind but
 * source, and their text form. `--json` prints the same objects; nothing stores them.
 */
import type { InstallKind } from '@archon/paths/install-kind';

export type StepStatus = 'done' | 'failed' | 'skipped' | 'planned';

export interface Step {
  name: string;
  status: StepStatus;
  summary: string;
  /** The tail of a command's output, kept as evidence; never parsed. */
  output?: string;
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

export interface UpdateReport {
  ok: boolean;
  dryRun: boolean;
  installKind: 'source';
  checkout: string;
  from: string;
  /** The commit the checkout is moved to, null when the target did not resolve. */
  target: string | null;
  /** `--ref`, or the upstream of the checkout's branch. */
  targetRef: string | null;
  hold: {
    /** The install hold set before this update; it is never lifted here. */
    before: InstallHold | null;
    /** The hold this update set; the lift recognises it by the set id `setHold` returned. */
    setByThisUpdate: InstallHold | null;
    liftedByThisUpdate: boolean;
  };
  steps: Step[];
  /** What the operator restarts by hand: the engine has no supported restart for these. */
  restart: Restart[];
  message: string;
}

/** Any install kind but source: nothing was read or changed. */
export interface UpdateRefusal {
  ok: false;
  installKind: Exclude<InstallKind, 'source'>;
  /** The commands that update this kind of install, in order. */
  instead: string[];
  message: string;
}

export type UpdateResult = UpdateReport | UpdateRefusal;

const RUNNING_WORK =
  'https://archon.diy/getting-started/updating/#update-without-breaking-running-work';
const RELEASE_FOLLOW_UP = [
  'archon provider add <the providers you use>',
  'archon plugin update coleam00/Archon/plugins/forge-github   # if you installed it',
];

/** What to run on an install `archon update` does not update. */
export function refusal(
  installKind: Exclude<InstallKind, 'source'>,
  platform: NodeJS.Platform = process.platform
): UpdateRefusal {
  const notSource = 'archon update updates a source checkout only.';
  switch (installKind) {
    case 'docker':
      return {
        ok: false,
        installKind,
        instead: [
          'docker compose pull && docker compose up -d   # Compose, from the directory with your docker-compose.yml',
          'docker pull ghcr.io/coleam00/archon:latest   # docker run: then remove the container and run it again with the same options',
        ],
        message: `This Archon runs in Docker; ${notSource} Pull the new image and recreate the container from it; a restart alone keeps the old image. A Compose deployment that builds from the repository updates as https://archon.diy/deployment/docker/#update says.`,
      };
    case 'homebrew':
      return {
        ok: false,
        installKind,
        instead: ['brew update', 'brew upgrade archon', ...RELEASE_FOLLOW_UP],
        message: `Homebrew installed this Archon; ${notSource} Upgrade it with Homebrew, then reinstall the providers you use. To keep running work safe, first follow ${RUNNING_WORK}`,
      };
    case 'quick-installer':
      return {
        ok: false,
        installKind,
        instead: [
          platform === 'win32'
            ? 'irm https://archon.diy/install.ps1 | iex'
            : 'curl -fsSL https://archon.diy/install | bash',
          ...RELEASE_FOLLOW_UP,
        ],
        message: `The quick installer installed this Archon; ${notSource} Run the installer again, then reinstall the providers you use. To keep running work safe, first follow ${RUNNING_WORK}`,
      };
  }
}

function restartLine(restart: Restart): string {
  return restart.kind === 'serve'
    ? `archon serve (pid ${restart.pid}, port ${restart.port}) keeps the code it loaded: restart it with whatever supervises it.`
    : 'archon processes you started by hand, such as `workflow wake --watch` or `workflow attention --watch`, keep the code they loaded: restart them.';
}

export function renderResult(result: UpdateResult): string {
  if (result.installKind !== 'source')
    return [result.message, 'Run instead:', ...result.instead.map(line => `  ${line}`)].join('\n');
  const mark: Record<StepStatus, string> = {
    done: 'ok',
    failed: 'FAILED',
    skipped: 'skipped',
    planned: 'plan',
  };
  const lines = [`Archon update of ${result.checkout}${result.dryRun ? ' (dry run)' : ''}`];
  for (const entry of result.steps) {
    lines.push(`  ${mark[entry.status].padEnd(8)}${entry.name}: ${entry.summary}`);
    if (entry.status === 'failed' && entry.output)
      lines.push(...entry.output.split('\n').map(line => `            ${line}`));
  }
  for (const restart of result.restart) lines.push(`  restart ${restartLine(restart)}`);
  lines.push(result.message);
  return lines.join('\n');
}
