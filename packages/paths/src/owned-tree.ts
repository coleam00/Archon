import { tellOperator } from './operator-warning';
import { type ChildProcess, spawn } from 'node:child_process';
import { Socket } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { envPath } from './env-path';
import { createLogger } from './logger';
import { stopOwnedGroup, terminateTree } from './plugin-process';
import { WindowsJob } from './windows-job';
import {
  readWindowsProcesses,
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
 * On Windows the tree is stopped through `stopOwnedGroup` until the command's exit is observed;
 * a tree whose root exit was already observed cannot be stopped there yet (issue 7039), but
 * `members` still names what it left: all of it when a job holds the tree (`windowsJob`), else
 * what the process table still connects to the root.
 */
export interface OwnedTree {
  /** The command itself: its pid, stdio, exit code and signal are its own. */
  readonly child: ChildProcess;
  /**
   * Signal every process in the tree. SIGTERM is one pass; SIGKILL repeats until nothing but
   * the keeper is left, resolves only then, and ends ownership. Resolves false when the tree
   * cannot be reached: on Windows after the command exited. If the keeper was killed, the
   * group is signalled only while the command is unreaped, and rejects once it exited.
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
  /** End ownership after a normal end. Processes still in the tree keep running. */
  release(): void;
}

type Stdio = 'pipe' | 'ignore' | 'inherit';

export interface OwnedTreeOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio: readonly [Stdio, Stdio, Stdio];
  /**
   * On Windows, hold the tree in a job object, so `members` names all of it also after the
   * command exited. Only for a command that starts nothing until its owner asks it to, such as a
   * provider host: what it starts before the assignment that follows the spawn is not in the job.
   *
   * The job only lists. It is not ended through, because it also holds a detached Archon run the
   * command started, which its owner does not own.
   */
  windowsJob?: true;
}

/** How long a stop waits for the keeper's answer before it reports the tree as unproven. */
const STOP_ANSWER_MS = 5000;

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

/** A job that holds the just-spawned `pid`, or why there is none. */
function holdInJob(pid: number): WindowsJob | Error {
  let job: WindowsJob | undefined;
  try {
    job = WindowsJob.create();
    job.assign(pid);
    return job;
  } catch (cause) {
    job?.close();
    return new Error('process tree is not held in a job object', { cause });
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

export function spawnOwnedTree(
  command: string,
  args: readonly string[],
  options: OwnedTreeOptions
): OwnedTree {
  const base = { cwd: options.cwd, env: options.env, windowsHide: true };
  // A command `spawn` cannot start keeps its native error ('error' with ENOENT or EACCES).
  // Nothing runs then, so there is no tree to own.
  if (process.platform === 'win32' || !findableCommand(command, options)) {
    const spawnedAt = Date.now();
    const child = spawn(command, [...args], {
      ...base,
      detached: process.platform !== 'win32',
      stdio: [...options.stdio],
    });
    const job =
      options.windowsJob && process.platform === 'win32' && child.pid !== undefined
        ? holdInJob(child.pid)
        : undefined;
    let left: WindowsProcessTree | undefined;
    return {
      child,
      stop: async () => {
        if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
          return false;
        await stopOwnedGroup(child, spawnedAt);
        return true;
      },
      members: async () => {
        if (child.pid === undefined) return [];
        if (job instanceof Error) throw job;
        if (job !== undefined) return job.pids().map(pid => ({ pid }));
        const listing = readWindowsProcesses();
        const spawned = toFileTime(spawnedAt);
        const exited = child.exitCode !== null || child.signalCode !== null;
        const tree = exited
          ? (left ??= WindowsProcessTree.fromExitedRoot(child.pid, listing, spawned))
          : WindowsProcessTree.fromRoot(child.pid, listing, spawned);
        return tree?.observe(listing).map(toTreeProcess) ?? [];
      },
      release: () => {
        if (job instanceof WindowsJob) job.close();
      },
    };
  }

  const [shell, ...flags] = leaderShell(options.env ?? process.env);
  const leader = [...flags, '-c', LEADER, 'archon-tree', KEEPER, command, ...args];
  const child = spawn(shell, leader, {
    ...base,
    detached: true,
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
    if (ended || keeperGone || control.destroyed)
      return Promise.reject(new Error('process tree is no longer owned'));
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
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error('process tree keeper exited; the tree can no longer be reached');
        if (child.pid !== undefined) await terminateTree(child.pid, signal);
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
