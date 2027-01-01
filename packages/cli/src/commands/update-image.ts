/**
 * `archon update` in Archon's Docker image. A process cannot replace the image it runs in, and
 * Archon takes no access to Docker, so the update is the same command twice: the first call
 * holds, waits and backs up (`prepare`), the operator replaces the image, and the second checks
 * the new image and lifts its hold (`complete`). Which of the two a call is, is decided once, from
 * the record of a prepared update in the home, whether its hold is still set (`recordInForce`),
 * and the build of the image (`readImageBuild`).
 *
 * No wake job here: the image has no scheduler, and the server does the waking. Nothing to
 * restart either: the new container starts every process again.
 */
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { DatabaseSchemaNotCurrentError } from '@archon/core/db/adapters/read-only';
import { canonicalPath } from '@archon/paths/canonical-path';
import type { HomeEntryName } from '@archon/paths/home-backup';
import { isMissingPathError } from '@archon/paths/missing-path';
import { replaceFileAsync } from '@archon/paths/replace-file';
import { shellWord } from '@archon/paths/shell-word';
import type { UpdateDeps, UpdateFlags } from './update';
import { errorText, StepFailure, type Check } from './update-move';
import { crossedPages } from './update-pages';
import { upgradingLines, type DockerReport, type InstallHold } from './update-report';
import { baseReport, UpdateSteps } from './update-steps';

/** The Docker install the update runs in. */
export interface ImageInstall {
  /** The version this image reports. */
  version: string;
  /** The release tag the image was published as; null for one built from the repository. */
  release: string | null;
  /** The Archon home, which holds the record of a prepared update. */
  home: string;
  /** The directory the CLI loaded its environment from; the checks run there. */
  invokedFrom: string;
  /** Whether a path is on a mount, so a new container still has it. */
  onMount(path: string): Promise<boolean>;
}

const RECORD_NAME = 'prepared-update.json' satisfies HomeEntryName;

const preparedUpdateSchema = z.object({
  from: z.object({ version: z.string(), build: z.string() }),
  /** The install hold in force; `own` when an update set it, so an update may lift it. */
  hold: z.object({ setId: z.string().nullable(), own: z.boolean() }),
  backup: z.string().nullable(),
  /** Null until the wait and the backup passed. */
  preparedAt: z.string().nullable(),
});
type PreparedUpdate = z.infer<typeof preparedUpdateSchema>;

const DOCKER_UPDATE_URL = 'https://archon.diy/deployment/docker/#update';

/** The one way this update shows a command of the container's CLI: as it is run from the host. */
function hostCommand(...args: string[]): string {
  const words = args.map(word => shellWord(word, 'linux')).join(' ');
  return `docker compose exec -u appuser app bun run cli ${words}`;
}

/** How each way to run Archon's image replaces it; `--wait` returns once the server is healthy. */
function imageCommands(release: string | null): string[] {
  const own = `# with a Dockerfile.user: ${DOCKER_UPDATE_URL}`;
  if (release === null)
    return [
      'git pull && docker compose up -d --build --wait   # in the checkout, with the --profile flags you start it with',
      own,
    ];
  return [
    'docker compose pull && docker compose up -d --wait   # Compose, from the folder with your docker-compose.yml',
    'docker pull ghcr.io/coleam00/archon:latest   # docker run: then remove the container and run it again with the same options',
    own,
  ];
}

/**
 * The mount point that holds `path`, by `/proc/self/mountinfo`: the longest one above it. `/` is
 * the container's own layer, which goes with the container.
 */
export function mountPointOf(mountinfo: string, path: string): string {
  return mountinfo
    .split('\n')
    .map(line => line.split(' ')[4] ?? '')
    .filter(Boolean)
    .map(point =>
      // The kernel writes a space, a tab, a newline and a backslash as octal.
      point.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)))
    )
    .filter(point => point === '/' || path === point || path.startsWith(`${point}/`))
    .reduce((longest, point) => (point.length > longest.length ? point : longest), '/');
}

export async function onMount(path: string): Promise<boolean> {
  const mountinfo = await readFile('/proc/self/mountinfo', 'utf8');
  return mountPointOf(mountinfo, await canonicalPath(path)) !== '/';
}

class ImageUpdate extends UpdateSteps<DockerReport> {
  /** Whether the image was replaced since the update was prepared; decides what a stop says. */
  private imageChanged = false;

  constructor(
    flags: UpdateFlags,
    private readonly install: ImageInstall,
    deps: UpdateDeps,
    report: DockerReport
  ) {
    super(flags, install.invokedFrom, deps, report);
  }

  async run(): Promise<DockerReport> {
    const { install, report } = this;
    try {
      if (this.flags.ref !== undefined)
        this.steps.fail(
          'preflight',
          '--ref does not apply to Docker: the image you pull or build decides the version'
        );
      const build = this.deps.revision();
      if (build === undefined)
        return this.steps.fail(
          'preflight',
          "this image names no build, so a second call could not tell that it was replaced: use the published image, or build with the repository's Dockerfile"
        );
      const hold = await this.deps.currentHold();
      report.hold.before = hold;
      const record = await this.recordInForce(hold, build);
      if (hold !== null && record?.hold.own) this.takeUp(hold);
      if (record && record.from.build !== build) {
        this.imageChanged = true;
        return await this.complete(record);
      }
      if (record?.preparedAt) return this.unchanged(record, record.preparedAt);
      return await this.prepare({ version: install.version, build });
    } catch (error) {
      return this.stopped(error);
    }
  }

  /**
   * The record of a prepared update, while the hold it was prepared under is the one still set.
   * Once that hold is gone, work may have started since, so neither the wait nor the backup says
   * anything about a later image change: the record is dropped and this call prepares anew. Giving
   * up and lifting the hold by hand after the image change look the same here, and get the same.
   */
  private async recordInForce(
    hold: InstallHold | null,
    build: string
  ): Promise<PreparedUpdate | undefined> {
    const record = await this.readRecord();
    if (record === undefined || (hold !== null && hold.setId === record.hold.setId)) return record;
    this.steps.record(
      'earlier-update',
      'skipped',
      `the hold of an update started on ${record.from.version} is no longer set, so that update has ended${record.from.build === build ? '' : ' without its checks on this image'}`
    );
    if (!this.flags.dryRun) await rm(this.recordPath(), { force: true });
    return undefined;
  }

  /**
   * The home's, the bundled and the installed workflows. The image's folder is no project, so the
   * validation itself leaves open what a project supplies.
   */
  protected override ownChecks(): Check[] {
    return [
      {
        name: 'validate',
        summary:
          'archon validate workflows --all, outside every project: what a project supplies is not checked',
        args: ['validate', 'workflows', '--all', '--json'],
        cwd: this.cwd,
      },
    ];
  }

  /** The hold set now is the one an earlier call of this update set: this call may lift it. */
  private takeUp(hold: InstallHold): void {
    this.report.hold.before = null;
    this.report.hold.setByThisUpdate = hold;
    this.setId = hold.setId ?? undefined;
  }

  private async prepare(from: PreparedUpdate['from']): Promise<DockerReport> {
    const { deps, report, flags, install } = this;
    if ((await this.isCurrent()) && report.hold.setByThisUpdate === null) {
      report.stage = 'current';
      return this.finish(`Already at ${install.release}; nothing to update.`);
    }
    await this.requireMounts();
    this.requireDatabaseBackup();
    this.sources = await this.readSources();
    this.steps.record(
      'preflight',
      'done',
      [
        `image of ${install.version}${install.release === null ? ', built from the repository' : ''}`,
        ...this.describeEngine(await deps.runs()),
      ].join('; ')
    );
    if (flags.dryRun) {
      this.planHoldToBackup();
      return this.planned('replace the image, then run archon update again');
    }
    const pages = upgradingLines(report.upgrading);
    if (pages.length > 0) await deps.announce(pages.join('\n'));
    await this.hold();
    const own = report.hold.setByThisUpdate;
    const hold = { setId: (own ?? report.hold.before)?.setId ?? null, own: own !== null };
    // Before the wait, so a call that stops in it can go on under its own hold.
    await this.writeRecord({ from, hold, backup: null, preparedAt: null });
    await this.waitForQuiet();
    report.backup = await this.backup();
    // A paused run can be answered and resume during the backup.
    if ((await deps.runs()).live.length > 0) await this.waitForQuiet();
    const preparedAt = deps.now().toISOString();
    await this.writeRecord({ from, hold, backup: report.backup, preparedAt });
    report.stage = 'prepared';
    report.next = [...imageCommands(install.release), this.nextCall()];
    return this.finish(
      [
        'Ready for the new image: new starts are held and no run is live.',
        ...(report.backup === null ? [] : [`The backup is in the container, at ${report.backup}.`]),
        'Replace the image now, because a paused run that someone answers can go on.',
        own
          ? 'Then run archon update again: it checks the new image and lifts the hold.'
          : 'Then run archon update again: it checks the new image.',
        ...this.holdLeft(),
        ...this.givingUp(),
      ].join(' ')
    );
  }

  /** Called again before the image was replaced: reads only. */
  private unchanged(record: PreparedUpdate, preparedAt: string): DockerReport {
    const { report, install } = this;
    report.stage = 'unchanged';
    report.backup = record.backup;
    report.next = [...imageCommands(install.release), this.nextCall()];
    report.message = [
      `The image has not changed since this update was prepared at ${preparedAt}, so nothing was done and the hold stays. Replace the image first. A restart keeps the old one, and so does a version pinned in your Compose file.`,
      ...this.givingUp(),
    ].join(' ');
    return report;
  }

  private async complete(record: PreparedUpdate): Promise<DockerReport> {
    const { report, install, flags } = this;
    report.from = record.from.version;
    report.target = install.version;
    report.targetRef = install.release;
    report.backup = record.backup;
    if (record.preparedAt === null)
      this.steps.record(
        'backup',
        'skipped',
        'the image was replaced before the first call finished, which recorded no backup'
      );
    this.sources = await this.readSources();
    if (flags.dryRun) return this.planned();
    await this.checks();
    this.requireChecksPassed();
    if (this.setId !== undefined) this.writes = await this.deps.openForWrites();
    await this.withdraw(
      record.from.version === install.version
        ? `Updated to a new build of ${install.version}`
        : `Updated from ${record.from.version} to ${install.version}`
    );
    await rm(this.recordPath(), { force: true });
    report.stage = 'finished';
    return report;
  }

  /** A dry run ends here; `between` is what happens before the checks, when they are a later call's. */
  private planned(between?: string): DockerReport {
    if (between !== undefined) this.steps.record('image', 'planned', between);
    this.planChecks();
    this.planWithdraw();
    this.report.stage = 'planned';
    return this.finish('Dry run: nothing was changed.');
  }

  private stopped(error: unknown): DockerReport {
    if (!(error instanceof StepFailure))
      this.steps.record('unexpected', 'failed', errorText(error));
    const { report, install } = this;
    const { setByThisUpdate, withdrawnByThisUpdate } = report.hold;
    const mine = setByThisUpdate !== null && !withdrawnByThisUpdate;
    report.ok = false;
    report.stage = 'stopped';
    report.next = [this.nextCall()];
    report.message = [
      `Update stopped: ${errorText(error)}.`,
      this.imageChanged ? `The new image runs ${install.version}.` : 'The image was not changed.',
      ...(mine ? ['The hold this update set stays set.'] : this.holdLeft()),
      'Fix the cause, then run archon update again.',
      ...(this.imageChanged ? [] : this.givingUp()),
    ].join(' ');
    return report;
  }

  /**
   * Names the latest release and the upgrading pages up to it, and answers whether this image is
   * already that release. An image built from the repository is no release, so it never is. A
   * failed lookup does not stop the update; the report says so (`upgrading`).
   */
  private async isCurrent(): Promise<boolean> {
    const { deps, install, report } = this;
    const bare = (tag: string): string => tag.replace(/^v/, '');
    const latest: { tag?: string } = {};
    report.upgrading = await crossedPages(async () => {
      latest.tag = await deps.latestRelease();
      return { from: install.version, to: bare(latest.tag) };
    }, deps.upgradingPages);
    if (install.release === null || latest.tag === undefined) return false;
    report.target = bare(latest.tag);
    report.targetRef = latest.tag;
    return Bun.semver.order(bare(install.release), report.target) >= 0;
  }

  /** What the second call needs must be there in the new container, so refuse before the hold. */
  private async requireMounts(): Promise<void> {
    const { install, deps, flags } = this;
    if (!(await install.onMount(install.home)))
      this.steps.fail(
        'preflight',
        `the Archon home ${install.home} is not on a volume or a mounted folder, so it goes with the container: mount one there first`
      );
    if (deps.store.kind === 'sqlite' && !(await install.onMount(flags.backupDir)))
      this.steps.fail(
        'preflight',
        `the backup folder ${flags.backupDir} is not on a volume or a mounted folder, so the backup would go with the container: mount one there, or name a mounted folder with --backup-dir`
      );
  }

  /**
   * The same command again, as run from the host. PostgreSQL's confirmation is added when this
   * call stopped for want of it.
   */
  private nextCall(): string {
    const { given, databaseBackedUp } = this.flags;
    const unconfirmed =
      this.report.stage === 'stopped' &&
      !this.imageChanged &&
      this.deps.store.kind === 'postgresql' &&
      !databaseBackedUp;
    const args = ['update', ...given, ...(unconfirmed ? ['--database-backed-up'] : [])];
    return `${hostCommand(...args)}   # docker run: docker exec -u appuser <container> bun run cli ...`;
  }

  /** The hold someone else set, which no call withdraws. */
  private holdLeft(): string[] {
    const { before } = this.report.hold;
    return before ? [`The hold set by ${before.setBy} at ${before.setAt} stays set.`] : [];
  }

  /** How to end a prepared update without a new image, when its hold is the update's own. */
  private givingUp(): string[] {
    if (this.setId === undefined) return [];
    const withdraw = hostCommand('hold', 'withdraw', '--install', '--set-id', this.setId);
    return [`To give up instead, lift the hold: ${withdraw}`];
  }

  private recordPath(): string {
    return join(this.install.home, RECORD_NAME);
  }

  private async readRecord(): Promise<PreparedUpdate | undefined> {
    const path = this.recordPath();
    try {
      return preparedUpdateSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    } catch (error) {
      if (isMissingPathError(error)) return undefined;
      return this.steps.fail(
        'preflight',
        `${path} does not read as a prepared update (${errorText(error)}): delete it to start over, and withdraw the hold that update set yourself`
      );
    }
  }

  private async writeRecord(record: PreparedUpdate): Promise<void> {
    await replaceFileAsync(this.recordPath(), `${JSON.stringify(record, null, 2)}\n`);
  }
}

/** One call of `archon update` in Archon's Docker image. */
export async function updateImage(
  flags: UpdateFlags,
  entry: ImageInstall & { connect(): Promise<UpdateDeps> }
): Promise<DockerReport> {
  const report: DockerReport = {
    ...baseReport(flags),
    installKind: 'docker',
    from: entry.version,
    stage: 'stopped',
    backup: null,
    next: [],
  };
  let deps: UpdateDeps;
  try {
    deps = await entry.connect();
  } catch (error) {
    const summary =
      error instanceof DatabaseSchemaNotCurrentError
        ? 'the database is not yet at the schema of this image, which the server brings it to when it starts: run archon update again once the container is healthy'
        : errorText(error);
    report.steps.push({ name: 'preflight', status: 'failed', summary });
    report.message = `Update stopped: ${summary}. Nothing was changed, and a hold that is set stays set.`;
    return report;
  }
  return new ImageUpdate(flags, entry, deps, report).run();
}
