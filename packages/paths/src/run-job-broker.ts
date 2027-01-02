/*
 * Starting the run job broker: the process through which a detached Archon run leaves a Windows
 * job object.
 *
 * Archon holds the processes it starts in jobs that grant no breakaway: a run owner's own
 * (`windows-run-job.ts` in core), and each agent's (`owned-tree.ts`). A detached run started from
 * inside one would end with it. The broker is a CLI process that exists outside the job, and the
 * pipe it serves is named in the environment the job's processes inherit. The CLI serves the
 * pipe and relays through it (`run-job-escape.ts` in cli).
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { BUNDLED_IS_BINARY } from './bundled-build';
import { readArchonCliCommand } from './cli-command';
import { keepDesktopForDetachedChild } from './windows-desktop-handoff';

/** In a process that runs inside a job Archon made: the pipe of the broker outside it. */
export const RUN_JOB_ESCAPE_ENV = 'ARCHON_RUN_JOB_ESCAPE';
export const RUN_JOB_ESCAPE_BUN_CONFIG_ARG = `--config=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`;
/** In the broker process only: the pipe it serves. */
export const RUN_JOB_BROKER_ENV = 'ARCHON_RUN_JOB_ESCAPE_BROKER';
/** What the broker prints once it serves its pipe. */
export const RUN_JOB_BROKER_READY = 'ready\n';
const BROKER_STARTUP_TIMEOUT_MS = 10_000;

/**
 * Start a broker that runs as `program`, the argv of this install's CLI, and return its pipe. It
 * serves until this process exits. A process that joins a job itself calls this first: the broker
 * is outside the job only because it already exists then.
 */
export async function startRunJobEscapeBroker(program: readonly string[]): Promise<string> {
  const pipe = `\\\\.\\pipe\\archon-run-escape-${randomUUID()}`;
  const [command = '', ...args] = program;
  const broker = spawn(
    command,
    BUNDLED_IS_BINARY ? args : [RUN_JOB_ESCAPE_BUN_CONFIG_ARG, ...args],
    {
      // The broker starts outside the job, so startup hooks cannot run here either.
      env: { ...process.env, BUN_OPTIONS: '', [RUN_JOB_BROKER_ENV]: pipe },
      // The owner never writes to stdin; its end closing is how the broker learns the owner
      // is gone. `detached` keeps the broker out of the runtime's own kill-on-close job.
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
      windowsHide: true,
    }
  );
  keepDesktopForDetachedChild(broker.pid);
  await waitForRunJobEscapeBroker(broker);
  return pipe;
}

let agentBroker: Promise<string> | undefined;

/**
 * The environment an agent's process needs on Windows so that a run it starts outlives its job:
 * the pipe this process inherited or set as a run's owner, else that of a broker started for the
 * first agent and kept for the later ones. Empty on other platforms, and where no CLI command was
 * published, since the agent then has no `archon` of this install to start a run with.
 */
export async function runJobEscapeEnv(): Promise<Readonly<Record<string, string>>> {
  if (process.platform !== 'win32') return {};
  const inherited = process.env[RUN_JOB_ESCAPE_ENV];
  if (inherited) return { [RUN_JOB_ESCAPE_ENV]: inherited };
  const program = readArchonCliCommand();
  if (program === undefined) return {};
  agentBroker ??= startRunJobEscapeBroker(program).catch((error: unknown) => {
    // One failed start must not refuse every later agent of a long-lived server.
    agentBroker = undefined;
    throw error;
  });
  return { [RUN_JOB_ESCAPE_ENV]: await agentBroker };
}

export async function waitForRunJobEscapeBroker(
  broker: ChildProcessByStdio<Writable, Readable, Readable>,
  timeoutMs = BROKER_STARTUP_TIMEOUT_MS
): Promise<void> {
  let stderr = '';
  const captureError = (chunk: Buffer): void => {
    stderr = (stderr + chunk.toString()).slice(-8_192);
  };
  broker.stderr.on('data', captureError);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onClose: ((code: number | null) => void) | undefined;
  try {
    await new Promise<void>((resolveReady, reject) => {
      let output = '';
      timer = setTimeout(() => {
        reject(
          new Error(
            `Windows run job broker did not become ready within ${String(timeoutMs)} ms${stderr ? `: ${stderr}` : ''}`
          )
        );
      }, timeoutMs);
      broker.once('error', reject);
      onClose = code => {
        reject(
          new Error(
            `Windows run job broker exited during startup (code ${String(code)})${stderr ? `: ${stderr}` : ''}`
          )
        );
      };
      broker.once('close', onClose);
      broker.stdout.setEncoding('utf8');
      broker.stdout.on('data', (chunk: string) => {
        output += chunk;
        if (output.includes(RUN_JOB_BROKER_READY)) resolveReady();
      });
    });
  } catch (error) {
    broker.kill();
    throw error;
  } finally {
    clearTimeout(timer);
    if (onClose !== undefined) broker.removeListener('close', onClose);
    broker.stdout.destroy();
    broker.stderr.destroy();
  }
}
