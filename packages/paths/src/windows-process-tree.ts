/*
 * Ending a process tree on Windows, and proving it ended.
 *
 * Windows has no process group to signal. `taskkill /T` kills the tree it can see from the
 * root, so it misses a descendant whose parent already exited or that was spawned during its
 * walk, and its exit code says neither: it is non-zero when a member exited during the walk
 * (or the root was already gone), and zero even when a member survived. Signal 0 is no proof
 * either: it can fail to report a process gone that no listing shows any more. The proof
 * here is the process table, read through `Get-CimInstance Win32_Process`: the stop returns
 * only once no member of the tree is listed.
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Upper bound on one `taskkill` or process listing. The first CIM query on a machine can take seconds. */
const COMMAND_TIMEOUT_MS = 30_000;

/**
 * How many listings the stop takes after `taskkill`, killing what each one still shows,
 * before it reports that it could not confirm the tree ended. A bound on attempts, not on
 * time: running out never counts as proof that anything ended.
 */
const MAX_CONFIRM_ROUNDS = 5;

export interface WindowsProcessRow {
  readonly pid: number;
  readonly parentPid: number;
  /** Creation time in UTC .NET ticks. Pins the process's identity across PID reuse. */
  readonly created: bigint;
}

export interface WindowsProcessListing {
  /** UTC .NET ticks, read after the table was enumerated. */
  readonly takenAt: bigint;
  readonly rows: readonly WindowsProcessRow[];
}

interface TreeMember {
  readonly pid: number;
  readonly created: bigint;
  /** Time of the first listing that no longer showed this process. */
  goneBy: bigint | undefined;
}

/**
 * The members of one process tree, tracked across successive listings.
 *
 * Membership is identity, never a name: a process joins when its parent is a member, it
 * was created no earlier than that parent, and, when the parent has exited, no later than
 * the listing that first showed the parent gone. Windows keeps a child's `ParentProcessId`
 * after the parent exits, so this still finds a child whose parent ended before it did,
 * which is what `taskkill /T` misses.
 *
 * Known limit: a member that exits, has its PID reused, and whose reuser spawns a child
 * before the next listing makes that child indistinguishable from a real descendant.
 * Windows records no parent identity beyond the PID. The window is one listing interval.
 */
export class WindowsProcessTree {
  private readonly members: TreeMember[];

  private constructor(root: WindowsProcessRow) {
    this.members = [{ pid: root.pid, created: root.created, goneBy: undefined }];
  }

  /** `undefined` when the root is not listed, since then nothing pins its identity. */
  static fromRoot(rootPid: number, listing: WindowsProcessListing): WindowsProcessTree | undefined {
    const root = listing.rows.find(row => row.pid === rootPid);
    if (!root) return undefined;
    const tree = new WindowsProcessTree(root);
    tree.observe(listing);
    return tree;
  }

  /** Record `listing` and return the PIDs of members it still shows running. */
  observe(listing: WindowsProcessListing): number[] {
    for (const member of this.members) {
      if (member.goneBy !== undefined) continue;
      if (!listing.rows.some(row => isMember(row, member))) member.goneBy = listing.takenAt;
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const row of listing.rows) {
        if (this.members.some(member => isMember(row, member))) continue;
        if (this.members.some(parent => isChildOf(row, parent))) {
          this.members.push({ pid: row.pid, created: row.created, goneBy: undefined });
          grew = true;
        }
      }
    }
    return this.members.filter(member => member.goneBy === undefined).map(member => member.pid);
  }
}

function isMember(row: WindowsProcessRow, member: TreeMember): boolean {
  return row.pid === member.pid && row.created === member.created;
}

function isChildOf(row: WindowsProcessRow, parent: TreeMember): boolean {
  return (
    row.parentPid === parent.pid &&
    row.created >= parent.created &&
    (parent.goneBy === undefined || row.created < parent.goneBy)
  );
}

// Encoded rather than passed through `-Command`, so Windows argument quoting cannot alter
// it. Rows without a `CreationDate` are the kernel's own (Idle, System).
const LIST_PROCESSES_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$rows = @(Get-CimInstance -ClassName Win32_Process | Where-Object { $null -ne $_.CreationDate } | ForEach-Object {',
  '  [pscustomobject]@{ pid = [int]$_.ProcessId; parentPid = [int]$_.ParentProcessId; created = $_.CreationDate.ToUniversalTime().Ticks.ToString() }',
  '})',
  '[pscustomobject]@{ takenAt = [DateTime]::UtcNow.Ticks.ToString(); rows = $rows } | ConvertTo-Json -Compress -Depth 3',
].join('\n');

const TICKS = /^\d+$/;

/** Parse the listing script's JSON; throws on any other shape. */
export function parseWindowsProcessListing(json: string): WindowsProcessListing {
  const invalid = (): Error => new Error('Windows process listing had an unexpected shape');
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== 'object' || parsed === null) throw invalid();
  const { takenAt, rows } = parsed as { takenAt?: unknown; rows?: unknown };
  if (typeof takenAt !== 'string' || !TICKS.test(takenAt) || !Array.isArray(rows)) throw invalid();
  return {
    takenAt: BigInt(takenAt),
    rows: rows.map((row: unknown): WindowsProcessRow => {
      if (typeof row !== 'object' || row === null) throw invalid();
      const { pid, parentPid, created } = row as Record<string, unknown>;
      if (
        !Number.isInteger(pid) ||
        !Number.isInteger(parentPid) ||
        typeof created !== 'string' ||
        !TICKS.test(created)
      )
        throw invalid();
      return { pid: pid as number, parentPid: parentPid as number, created: BigInt(created) };
    }),
  };
}

const systemExe = (...parts: string[]): string =>
  join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', ...parts);

async function listWindowsProcesses(): Promise<WindowsProcessListing> {
  const { stdout } = await execFileAsync(
    systemExe('WindowsPowerShell', 'v1.0', 'powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(LIST_PROCESSES_SCRIPT, 'utf16le').toString('base64'),
    ],
    { timeout: COMMAND_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }
  );
  return parseWindowsProcessListing(stdout);
}

async function runTaskkill(pid: number): Promise<unknown> {
  return execFileAsync(systemExe('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
    timeout: COMMAND_TIMEOUT_MS,
    windowsHide: true,
  });
}

export interface WindowsTreeStopDeps {
  list: () => Promise<WindowsProcessListing>;
  taskkill: (pid: number) => Promise<unknown>;
  /** End one listed member by its exact PID. */
  kill: (pid: number) => void;
}

const defaultDeps: WindowsTreeStopDeps = {
  list: listWindowsProcesses,
  taskkill: runTaskkill,
  kill: pid => process.kill(pid),
};

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * End each survivor by its exact PID, right after the listing that showed it. Returns the
 * last failure other than "already gone", which the next listing checks for itself.
 */
function killSurvivors(
  survivors: readonly number[],
  deps: WindowsTreeStopDeps
): string | undefined {
  let failure: string | undefined;
  for (const survivor of survivors) {
    try {
      deps.kill(survivor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failure = message(error);
    }
  }
  return failure;
}

/**
 * End the tree rooted at `pid` and return only once a listing shows no member of it.
 * Throws, naming what still runs, when that cannot be shown.
 *
 * A root already gone before the stop resolves, unless processes still name it as their
 * parent: its identity is unknown then, so they may be its orphans or children of an
 * earlier holder of the PID. Nothing is killed on that guess, neither they nor `pid`.
 */
export async function terminateWindowsTree(
  pid: number,
  deps: WindowsTreeStopDeps = defaultDeps
): Promise<void> {
  const before = await deps.list();
  const tree = WindowsProcessTree.fromRoot(pid, before);
  if (!tree) {
    const claimants = before.rows.filter(row => row.parentPid === pid).map(row => row.pid);
    if (claimants.length === 0) return;
    throw new Error(
      `Could not confirm process tree ${String(pid)} ended: its root was already gone, and ` +
        `processes ${claimants.join(', ')} name it as their parent`
    );
  }
  // `taskkill /T` does most of the work in one call; its exit code is evidence only.
  let killFailure: string | undefined;
  try {
    await deps.taskkill(pid);
  } catch (error) {
    killFailure = message(error);
  }
  let survivors: number[] = [];
  for (let round = 0; round < MAX_CONFIRM_ROUNDS; round++) {
    survivors = tree.observe(await deps.list());
    if (survivors.length === 0) return;
    // Every kill is followed by a listing, so the last round only lists.
    if (round === MAX_CONFIRM_ROUNDS - 1) break;
    killFailure = killSurvivors(survivors, deps) ?? killFailure;
  }
  throw new Error(
    `Could not confirm process tree ${String(pid)} ended: processes ` +
      `${survivors.join(', ')} are still running` +
      (killFailure === undefined ? '' : ` (${killFailure})`)
  );
}
