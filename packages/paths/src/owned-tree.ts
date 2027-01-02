import { type ChildProcess, type ChildProcessByStdio, spawn } from 'node:child_process';
import { Socket } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { envPath } from './env-path';
import { createLogger } from './logger';
import { tellOperator } from './operator-warning';
import { WindowsJob } from './windows-job';
import {
  readWindowsProcesses,
  terminateWindowsTree,
  toFileTime,
  toTreeProcess,
  type TreeProcess,
  WindowsProcessTree,
} from './windows-process-tree';

/**
 * A spawned command and every process it starts, held so that a stop can always reach them.
 *
 * On POSIX the command leads its own process group, and a keeper process stays in that group
 * beside it. A group id cannot be reused while any process is in the group, so while the
 * keeper lives the id is ours, even after the command itself exited and was reaped. Archon
 * never signals the group id itself: it asks the keeper, which signals the members it lists
 * from inside the group. That also catches a child the command starts while a stop is under
 * way, which a single `kill(-pgid)` can miss on macOS.
 *
 * On Windows a job object holds the tree when its owner asks for one (`windowsJob`): every process
 * the command starts is in the job, and ending the job ends them all, also after the command
 * exited. Without a job the tree is what the process table connects to the command, which a stop
 * reaches only until the command's exit is observed.
 *
 * The tree also ends when Archon dies: on POSIX the keeper ends it, on Windows only a job does.
 */
export interface OwnedTree<Child extends ChildProcess = ChildProcess> {
  /** The command itself: its pid, stdio, exit code and signal are its own. */
  readonly child: Child;
  /**
   * Signal every process in the tree. SIGTERM is one pass; SIGKILL repeats until nothing but
   * the keeper is left, resolves only then, and ends ownership. On Windows either signal ends the
   * tree, and ownership lasts until `release`. Resolves false when there is nothing to stop or the
   * tree cannot be reached: the command never started, or on Windows without `windowsJob` it
   * exited. Rejects when the tree cannot be shown gone. If the keeper was killed, the group is
   * signalled only while the command is unreaped, and a stop rejects once it exited.
   */
  stop(signal?: 'SIGTERM' | 'SIGKILL'): Promise<boolean>;
  /**
   * The tree's processes, the keeper's own left out, without signalling any. Names and start
   * times come from the Windows process table; a job and the keeper list only pids.
   * Rejects when the tree cannot be listed: the process table cannot be read, the keeper is
   * gone, or the tree is no longer owned. On Windows without `windowsJob`, ask once as soon as
   * the command exited: that listing pins what it left, and later ones follow it. A process
   * whose own parent exited before that listing is not found there.
   */
  members(): Promise<TreeProcess[]>;
  /**
   * End ownership. Processes still in the tree keep running. Every owner calls it, also after a
   * stop: on Windows it is what closes the job.
   */
  release(): void;
}

type Stdio = 'pipe' | 'ignore' | 'inherit';

/** The command's stream when it is piped, as `spawn` types it. */
type Piped<S extends Stdio, Stream> = S extends 'pipe' ? Stream : null;

export interface OwnedTreeOptions<
  In extends Stdio = Stdio,
  Out extends Stdio = Stdio,
  Err extends Stdio = Stdio,
> {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio: readonly [In, Out, Err];
  /**
   * On Windows, hold the tree in a job object, so `stop` and `members` reach all of it also after
   * the command exited, and it ends when Archon dies. A process the command starts before the
   * assignment that directly follows the spawn is not in the job: a stop reaches it only while
   * the command runs.
   *
   * Everything in the job ends with it, a detached process included. An Archon run that the
   * command starts leaves the job through the run job broker (`run-job-broker.ts`).
   */
  windowsJob?: true;
}

/** How long a stop waits for its proof, the keeper's answer or an empty job, before it rejects. */
const STOP_ANSWER_MS = 5000;

const NO_LONGER_OWNED = 'process tree is no longer owned';

// The keeper lists its group without a pipeline or nested command substitution, so the only
// process of its own that `ps` can show is `ps` itself, a direct child it skips. Zombies have
// ended. A member that survives every SIGKILL pass is reported, never waited on forever.
// TERM, INT and HUP are ignored so only the owner decides when the keeper ends; EOF on its
// control fd means the owner died, and the tree is ended as the old lifelines did.
const KEEPER = `trap '' TERM INT HUP
pg=$1; me=$$
members() {
  l=$(exec /bin/ps -A -o pid= -o ppid= -o pgid= -o stat=)
  m=
  while read -r p pp g s; do
    [ "$g" = "$pg" ] || continue
    [ "$p" = "$me" ] && continue
    [ "$pp" = "$me" ] && continue
    case $s in Z*) continue ;; esac
    m="$m $p"
  done <<EOF
$l
EOF
}
end_all() {
  n=0
  members
  while [ -n "$m" ] && [ "$n" -lt 200 ]; do
    kill -KILL $m 2>/dev/null
    n=$((n + 1))
    members
  done
}
while IFS= read -r line; do
  case $line in
    TERM) members; [ -n "$m" ] && kill -TERM $m 2>/dev/null; echo signalled ;;
    LIST) members; echo "members$m" ;;
    KILL) end_all; if [ -n "$m" ]; then echo "survivors$m"; else echo empty; fi; exit 0 ;;
    RELEASE) exit 0 ;;
  esac
done
end_all`;

// The leader starts the keeper in its own group, then becomes the command. fd 3 is the
// keeper's control channel; the command never inherits it. It is closed by a bare
// `exec 3>&-` first: bash keeps a saved copy of fd 3 open across `exec "$@" 3>&-`, and a
// command holding it would hide the keeper's death from Archon.
const LEADER = `k=$1; shift
/bin/sh -c "$k" archon-keeper "$$" <&3 >&3 2>/dev/null &
exec 3>&-
exec "$@"`;

/**
 * Whether `command` names an executable `spawn` would find, so a missing one fails natively.
 * Exported so a check that a command is available asks the question the spawn asks.
 */
export function findableCommand(
  command: string,
  options: Pick<OwnedTreeOptions, 'cwd' | 'env'>
): boolean {
  const cwd = options.cwd ?? process.cwd();
  if (command.includes('/')) {
    return Bun.which(isAbsolute(command) ? command : resolve(cwd, command)) !== null;
  }
  return (
    Bun.which(command, {
      PATH: (options.env && envPath(options.env)) ?? envPath(process.env) ?? '',
      cwd,
    }) !== null
  );
}

const notHeld = (cause: unknown): Error =>
  new Error('process tree is not held in a job object', { cause });

/** A job for the command about to start, which ends its members when Archon dies. */
function newJob(): WindowsJob | Error {
  let job: WindowsJob | undefined;
  try {
    job = WindowsJob.create();
    job.killOnClose();
    return job;
  } catch (cause) {
    job?.close();
    return notHeld(cause);
  }
}

/** `job` with the just-spawned `pid` in it, or why it is not. */
function assigned(job: WindowsJob, pid: number): WindowsJob | Error {
  try {
    job.assign(pid);
    return job;
  } catch (cause) {
    job.close();
    return notHeld(cause);
  }
}

/**
 * The shell that becomes the command, as argv. Some `/bin/sh`, such as dash, drop a variable
 * whose name is no shell identifier, for example `npm_config_@scope:registry`. Bash passes it
 * on, and with `--posix` reads no startup file. Never hand such a variable over as an argument:
 * every user of the machine can read those, and its value may be a credential.
 */
function leaderShell(env: NodeJS.ProcessEnv): readonly [string, ...string[]] {
  const names = Object.keys(env).filter(
    name => env[name] !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
  );
  if (names.length === 0) return ['/bin/sh'];
  const bash = Bun.which('bash');
  if (bash !== null) return [bash, '--posix'];
  // Without bash the command still runs, as it does for every other variable.
  createLogger('paths.owned-tree').warn({ names }, 'owned_tree.env_names_may_be_dropped');
  tellOperator(`Without bash, the shell may drop these environment variables: ${names.join(', ')}`);
  return ['/bin/sh'];
}

/** Whether the runtime reported the exit: from then on its PID may be another process's. */
function exitObserved(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Signal the group `pid` leads. Only for a leader whose exit is not observed: until then it is
 * unreaped, even as a zombie, so no other process can have its PID or its group id.
 */
function signalGroup(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

function spawnWindowsTree(
  command: string,
  args: readonly string[],
  options: OwnedTreeOptions
): OwnedTree {
  // Ready before the spawn, so only the assignment is left for after it.
  let job = options.windowsJob && newJob();
  const spawnedAt = Date.now();
  let child: ChildProcess;
  try {
    child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      stdio: [...options.stdio],
    });
  } catch (error) {
    if (job instanceof WindowsJob) job.close();
    throw error;
  }
  const { pid } = child;
  if (job instanceof WindowsJob && pid !== undefined) job = assigned(job, pid);
  let released = false;
  let left: WindowsProcessTree | undefined;
  return {
    child,
    stop: async () => {
      if (pid === undefined) return false;
      if (released) throw new Error(NO_LONGER_OWNED);
      const running = !exitObserved(child);
      if (!running && job === undefined) return false;
      try {
        // Also reaches what the command started before it was in the job.
        if (running) await terminateWindowsTree(pid, spawnedAt);
      } finally {
        if (job instanceof WindowsJob) await job.endAll(STOP_ANSWER_MS);
      }
      // What the table did not connect to the command may still run.
      if (job instanceof Error) throw job;
      return true;
    },
    members: async () => {
      if (pid === undefined) return [];
      if (released) throw new Error(NO_LONGER_OWNED);
      if (job instanceof Error) throw job;
      if (job !== undefined) return job.pids().map(pid => ({ pid }));
      const listing = readWindowsProcesses();
      const spawned = toFileTime(spawnedAt);
      const tree = exitObserved(child)
        ? (left ??= WindowsProcessTree.fromExitedRoot(pid, listing, spawned))
        : WindowsProcessTree.fromRoot(pid, listing, spawned);
      return tree.observe(listing).map(toTreeProcess);
    },
    release: () => {
      if (released) return;
      released = true;
      if (!(job instanceof WindowsJob)) return;
      job.killOnClose(false);
      job.close();
    },
  };
}

export function spawnOwnedTree<In extends Stdio, Out extends Stdio, Err extends Stdio>(
  command: string,
  args: readonly string[],
  options: OwnedTreeOptions<In, Out, Err>
): OwnedTree<ChildProcessByStdio<Piped<In, Writable>, Piped<Out, Readable>, Piped<Err, Readable>>> {
  const start = process.platform === 'win32' ? spawnWindowsTree : spawnPosixTree;
  // `spawn` types its streams only for stdio given as literals, which both spawns pass on.
  return start(command, args, options) as ReturnType<typeof spawnOwnedTree<In, Out, Err>>;
}

function spawnPosixTree(
  command: string,
  args: readonly string[],
  options: OwnedTreeOptions
): OwnedTree {
  const base = { cwd: options.cwd, env: options.env, windowsHide: true, detached: true };
  // A command `spawn` cannot start keeps its native error ('error' with ENOENT or EACCES).
  // Nothing runs then, so there is no tree to own. Should it start after all, it has no keeper.
  if (!findableCommand(command, options)) {
    const child = spawn(command, [...args], { ...base, stdio: [...options.stdio] });
    return {
      child,
      stop: async (signal = 'SIGKILL') => {
        if (child.pid === undefined || exitObserved(child)) return false;
        signalGroup(child.pid, signal);
        return true;
      },
      members: async () => {
        if (child.pid === undefined) return [];
        throw new Error('process tree has no keeper to list it');
      },
      release: () => undefined,
    };
  }

  const [shell, ...flags] = leaderShell(options.env ?? process.env);
  const leader = [...flags, '-c', LEADER, 'archon-tree', KEEPER, command, ...args];
  const child = spawn(shell, leader, {
    ...base,
    stdio: [...options.stdio, 'pipe'],
  });
  const control = child.stdio[3];
  // An extra 'pipe' is a duplex socket: requests go out on it and answers come back.
  if (!(control instanceof Socket)) throw new Error('process tree keeper has no control channel');
  // EPIPE means the keeper already exited; the next stop reports that.
  control.on('error', () => undefined);
  // The keeper must not keep Archon alive. When Archon exits, the keeper reads EOF and ends
  // the tree, as the owner-death lifelines it replaces did.
  control.unref();
  const answers: string[] = [];
  const waiting: ((answer: string | undefined) => void)[] = [];
  let keeperGone = false;
  const lines = createInterface({ input: control });
  lines.on('line', line => {
    const next = waiting.shift();
    if (next) next(line);
    else answers.push(line);
  });
  const keeperExited = (): void => {
    keeperGone = true;
    for (const next of waiting.splice(0)) next(undefined);
  };
  // On Linux a keeper that exits while Archon's write is unread resets the socket: the
  // reading interface re-emits that ECONNRESET, and the socket's close, not an end of input,
  // is then what says the keeper is gone.
  lines.on('error', () => undefined);
  lines.on('close', keeperExited);
  control.on('close', keeperExited);
  let ended = false;

  const ask = (message: string): Promise<string | undefined> => {
    if (ended || keeperGone || control.destroyed) return Promise.reject(new Error(NO_LONGER_OWNED));
    const answer = new Promise<string | undefined>(resolveAnswer => {
      const queued = answers.shift();
      if (queued !== undefined) resolveAnswer(queued);
      else waiting.push(resolveAnswer);
    });
    control.write(`${message}\n`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`process tree keeper did not answer ${message}`));
      }, STOP_ANSWER_MS);
    });
    return Promise.race([answer, deadline]).finally(() => {
      clearTimeout(timer);
    });
  };

  return {
    child,
    stop: async (signal = 'SIGKILL') => {
      if (keeperGone && !ended) {
        // Something killed the keeper. The group id is ours again only while the command is
        // unreaped; once it exited, nothing is signalled and its leftovers are out of reach.
        if (exitObserved(child))
          throw new Error('process tree keeper exited; the tree can no longer be reached');
        if (child.pid !== undefined) signalGroup(child.pid, signal);
        if (signal === 'SIGKILL') ended = true;
        return true;
      }
      const answer = await ask(signal === 'SIGKILL' ? 'KILL' : 'TERM');
      if (signal === 'SIGKILL') ended = true;
      if (answer === undefined) throw new Error('process tree keeper exited during a stop');
      if (answer.startsWith('survivors'))
        throw new Error(
          `process tree members survived SIGKILL:${answer.slice('survivors'.length)}`
        );
      return true;
    },
    members: async () => {
      const answer = await ask('LIST');
      if (answer === undefined || !answer.startsWith('members'))
        throw new Error('process tree keeper exited during a listing');
      return answer
        .slice('members'.length)
        .split(' ')
        .filter(pid => pid !== '')
        .map(pid => ({ pid: Number(pid) }));
    },
    release: () => {
      if (ended) return;
      ended = true;
      if (!keeperGone && !control.destroyed) control.end('RELEASE\n');
    },
  };
}
