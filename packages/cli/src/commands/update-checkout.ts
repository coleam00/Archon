/**
 * How `archon update` moves a source install: the checkout fast-forwards to its upstream or
 * to `--ref`, then installs its dependencies. Preflight and a dry run only read: git fetches
 * objects into a scratch object directory without moving a ref.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchWithRetry } from '@archon/git';
import { z } from 'zod';
import type { CommandResult, UpdateDeps, UpdateFlags } from './update';
import type { Check, Move, Planned, Steps } from './update-move';
import { errorText, tail } from './update-move';
import type { VersionRange } from './update-pages';
import type { Command, SourceReport } from './update-report';

/** The dependency install, with the Bun that runs this update, in the checkout. */
const INSTALL = [process.execPath, 'install', '--frozen-lockfile'];

/** The commit to move to, and for the upstream, where `fast-forward` fetches it from. */
interface TargetCommit {
  sha: string;
  upstream?: { remote: string; remoteRef: string };
}

interface Target extends TargetCommit {
  /** What git answered for the root `package.json` of the checkout's commit and the target's. */
  manifests: { from: CommandResult; to: CommandResult };
}

const manifestSchema = z.object({ version: z.string() });

/** The release version a commit's root `package.json` states. */
function versionIn(sha: string, manifest: CommandResult): string {
  if (manifest.code !== 0)
    throw new Error(`git could not read package.json at ${sha.slice(0, 12)}: ${tail(manifest)}`);
  try {
    return manifestSchema.parse(JSON.parse(manifest.stdout)).version;
  } catch (error) {
    throw new Error(`package.json at ${sha.slice(0, 12)} states no version: ${errorText(error)}`, {
      cause: error,
    });
  }
}

export class CheckoutMove implements Move {
  readonly unfinishedAtTarget = false;
  readonly subject = 'The checkout';
  private target: Target | undefined;

  constructor(
    private readonly checkout: string,
    private readonly flags: Pick<UpdateFlags, 'ref'>,
    private readonly deps: UpdateDeps,
    private readonly steps: Steps,
    private readonly report: SourceReport
  ) {}

  private git(...args: string[]): Promise<CommandResult> {
    return this.deps.exec(['git', ...args], this.checkout);
  }

  private async gitOut(name: string, ...args: string[]): Promise<string> {
    return this.checked(name, args, await this.git(...args));
  }

  private checked(name: string, args: string[], result: CommandResult): string {
    if (result.code !== 0)
      this.steps.fail(name, `git ${args.join(' ')} exited ${result.code}`, tail(result));
    return result.stdout.trim();
  }

  /** Fetch into the checkout; a failure that lasts is reported as `checked` reports any command. */
  private async fetch(name: string, args: string[], env?: Record<string, string>): Promise<void> {
    let failed = null as { argv: string[]; result: CommandResult } | null;
    // `deps.exec` takes no time limit, so the bound the runner is handed goes unused.
    const git = async (argv: string[]): Promise<CommandResult> => {
      failed = null;
      const result = await this.deps.exec(['git', ...argv], this.checkout, env);
      if (result.code === 0) return result;
      failed = { argv, result };
      throw Object.assign(new Error(`git ${argv.join(' ')} exited ${result.code}`), {
        code: result.code,
      });
    };
    try {
      await fetchWithRetry({ path: this.checkout, git }, args);
    } catch (error) {
      if (failed) this.checked(name, failed.argv, failed.result);
      throw error;
    }
  }

  /** Whether the checkout has local changes; `--no-optional-locks` keeps git from refreshing its index. */
  private dirty(name: string): Promise<string> {
    return this.gitOut(name, '--no-optional-locks', 'status', '--porcelain');
  }

  async inspect(): Promise<void> {
    this.report.from = await this.gitOut('preflight', 'rev-parse', 'HEAD');
    const dirty = await this.dirty('preflight');
    if (dirty)
      this.steps.fail(
        'preflight',
        'the checkout has local changes; commit or move them, then run the update again',
        dirty
      );
  }

  command(args: string[], cwd: string): Command {
    return { argv: this.deps.archon(...args), cwd };
  }

  async ready(): Promise<void> {
    // A checkout the update can move was already checked by `inspect`: no local changes.
  }

  async resolve(): Promise<void> {
    this.target = await this.resolveTarget();
    this.report.target = this.target.sha;
  }

  async versions(): Promise<VersionRange> {
    const { target, report } = this;
    if (!target) throw new Error('versions before the target resolved');
    return {
      from: versionIn(report.from, target.manifests.from),
      to: versionIn(target.sha, target.manifests.to),
    };
  }

  /**
   * The target, checked to be a fast-forward of the checkout. `--ref` names a commit this
   * checkout knows. Otherwise the upstream is read from its remote, in a dry run too, so its
   * plan is the one a run makes: `ls-remote` names its commit, and its objects are fetched into
   * a scratch object directory that borrows the checkout's (`inQuarantine`), so a refusal or a
   * dry run leaves no object, ref or `FETCH_HEAD` behind. `fast-forward` fetches it into the
   * checkout.
   */
  private async resolveTarget(): Promise<Target> {
    const { flags, report, steps } = this;
    if (flags.ref !== undefined) {
      report.targetRef = flags.ref;
      const known = await this.git('rev-parse', '--verify', '--quiet', `${flags.ref}^{commit}`);
      if (known.code !== 0)
        steps.fail(
          'preflight',
          `${flags.ref} is not a commit this checkout knows; fetch it first, then run the update again`
        );
      return this.fastForwardOf({ sha: known.stdout.trim() });
    }
    const noUpstream =
      'the checkout is on no branch with an upstream; name a commit it knows with --ref';
    const branch = await this.git('symbolic-ref', '--quiet', 'HEAD');
    if (branch.code !== 0) steps.fail('preflight', noUpstream);
    const upstream = await this.gitOut(
      'preflight',
      'for-each-ref',
      '--format=%(upstream:remotename)%00%(upstream:remoteref)',
      branch.stdout.trim()
    );
    const [remote, remoteRef] = upstream.split('\0');
    if (!remote || !remoteRef) return steps.fail('preflight', noUpstream);
    report.targetRef = `${remote}/${remoteRef.replace(/^refs\/heads\//, '')}`;
    const listed = await this.git('ls-remote', '--exit-code', remote, remoteRef);
    if (listed.code !== 0)
      steps.fail(
        'preflight',
        `git ls-remote ${remote} ${remoteRef} exited ${listed.code}, so the newest commit, and the upgrading pages up to it, are unknown; nothing was changed. Name a commit the checkout knows with --ref to go without the remote`,
        tail(listed)
      );
    const sha = listed.stdout
      .split('\n')
      .map(line => line.split('\t'))
      .find(([, ref]) => ref === remoteRef)?.[0];
    if (!sha) return steps.fail('preflight', `${remote} has no ${remoteRef}`);
    return this.inQuarantine(async env => {
      const quarantined = ['--no-write-fetch-head', '--no-auto-maintenance', '--refmap='];
      await this.fetch('preflight', ['--quiet', ...quarantined, remote, remoteRef], env);
      return this.fastForwardOf({ sha, upstream: { remote, remoteRef } }, env);
    });
  }

  /**
   * `target`, refused unless the checkout's HEAD is its ancestor. The manifests are read here,
   * while a quarantined target's objects exist; `versions` judges them, so one that does not
   * read refuses nothing.
   */
  private async fastForwardOf(target: TargetCommit, env?: Record<string, string>): Promise<Target> {
    const { report } = this;
    const args = ['merge-base', '--is-ancestor', report.from, target.sha];
    if ((await this.deps.exec(['git', ...args], this.checkout, env)).code !== 0)
      this.steps.fail(
        'preflight',
        `${report.targetRef} is not a fast-forward of the checkout's ${report.from}`
      );
    const manifestAt = (sha: string) =>
      this.deps.exec(['git', 'cat-file', 'blob', `${sha}:package.json`], this.checkout, env);
    return {
      ...target,
      manifests: { from: await manifestAt(report.from), to: await manifestAt(target.sha) },
    };
  }

  /**
   * Run git with a scratch object directory that reads the checkout's objects as alternates:
   * what git writes lands in the scratch directory, which is removed afterwards.
   */
  private async inQuarantine<T>(read: (env: Record<string, string>) => Promise<T>): Promise<T> {
    const objects = join(
      await this.gitOut('preflight', 'rev-parse', '--path-format=absolute', '--git-common-dir'),
      'objects'
    );
    const scratch = await mkdtemp(join(tmpdir(), 'archon-update-objects-'));
    try {
      return await read({
        GIT_OBJECT_DIRECTORY: scratch,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  describe(): string[] {
    const { report, deps, flags, checkout } = this;
    const from = report.from.slice(0, 12);
    const target = report.target ?? '';
    const onPath = deps.archonOnPath();
    let path = `archon on PATH runs ${onPath}, not this checkout`;
    if (onPath === null) path = 'archon is not on PATH';
    else if (onPath.startsWith(join(checkout, 'packages', 'cli')))
      path = 'archon on PATH runs this checkout';
    return [
      report.from === target
        ? `already at ${report.targetRef} (${from})`
        : `${from} -> ${report.targetRef} (${target.slice(0, 12)})`,
      flags.ref !== undefined ? 'target read from local refs' : 'upstream read from the remote',
      path,
    ];
  }

  planned(): { prepare: Planned[]; apply: Planned[] } {
    return {
      prepare: [],
      apply: [
        { name: 'fast-forward', summary: `git merge --ff-only ${this.report.targetRef}` },
        { name: 'install', summary: 'bun install --frozen-lockfile' },
      ],
    };
  }

  async prepare(): Promise<void> {
    // A checkout has nothing to prepare before the hold.
  }

  async apply(): Promise<Date> {
    await this.fastForward();
    return this.install();
  }

  private async fastForward(): Promise<void> {
    const target = this.target;
    if (!target) throw new Error('fast-forward before the target resolved');
    if (await this.dirty('fast-forward'))
      this.steps.fail(
        'fast-forward',
        'the checkout changed while the update waited; nothing was merged'
      );
    // The upstream's remote-tracking ref moves now, with the checkout, not in preflight.
    if (target.upstream)
      await this.fetch('fast-forward', [
        '--quiet',
        target.upstream.remote,
        target.upstream.remoteRef,
      ]);
    await this.gitOut('fast-forward', 'merge', '--ff-only', '--quiet', target.sha);
    this.steps.record('fast-forward', 'done', `now at ${target.sha.slice(0, 12)}`);
  }

  private async install(): Promise<Date> {
    const result = await this.deps.exec(INSTALL, this.checkout);
    if (result.code !== 0)
      this.steps.fail('install', 'bun install --frozen-lockfile failed', tail(result));
    this.steps.record('install', 'done', 'dependencies installed');
    return this.deps.now();
  }

  checks(): Check[] {
    return [
      {
        name: 'validate',
        summary: 'archon validate workflows --all, in the checkout',
        args: ['validate', 'workflows', '--all', '--json'],
        cwd: this.checkout,
      },
    ];
  }

  handSteps(): Command[] {
    return this.steps.passed('install') ? [] : [{ argv: INSTALL, cwd: this.checkout }];
  }

  subjectAfterChange(): string {
    return `The checkout is at ${this.report.target?.slice(0, 12)}, but the update did not finish.`;
  }

  /** A checkout keeps no way back: its previous commit is in git, for the operator to choose. */
  back(): null {
    return null;
  }

  updated(): string {
    return `Updated to ${this.report.targetRef} (${this.report.target?.slice(0, 12)})`;
  }

  async discard(): Promise<void> {
    // `prepare` leaves nothing behind.
  }
}
