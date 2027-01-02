/**
 * `archon workflow get`: the CLI's part in the `runGet` operation (a short id, and the run as
 * text), and its one mode outside the operation, `--events --json`.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import type { runGetOperationEntries } from '@archon/core/operations/run-get-operation';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { isFullRunId } from '@archon/core/workflows/run-id';
import {
  RunHistoryError,
  type NamedRunRead,
  type RunReader,
} from '@archon/core/workflows/run-read';
import { readNamedRun } from '@archon/core/workflows/start-state';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { CliReaders } from '../utils/command-host';
import { refused } from '../utils/print-refusal';
import { writeJsonLine } from '../utils/stdout';
import { runsProject } from './cwd-project-scope';
import type { OperationCallText, OperationHost } from './operator-operations';
import { waitingStartLines } from './queued-start-text';
import { missingRunLines } from './run-target';
import { readLeftArtifacts, runDetailLines } from './workflow-inspect';
import { refusedStartLines } from './workflow-run-output';
import {
  getLog,
  readNoStepRan,
  resolveRunIdArg,
  resolveRunTranscriptPath,
  RunIdRefusedError,
} from './workflow-shared';

type RunGet = (typeof runGetOperationEntries)['runGet'];

/** A reader that keeps what it read last, so the text comes from the read the operation made. */
export interface KeptRunReader extends RunReader {
  last(): { id: string; read: NamedRunRead };
}

export function keptRunReader(reader: RunReader): KeptRunReader {
  let kept: { id: string; read: NamedRunRead } | undefined;
  return {
    async read(id, options) {
      const read = await reader.read(id, options);
      kept = { id, read };
      return read;
    },
    last() {
      if (kept === undefined) throw new Error('No run was read');
      return kept;
    },
  };
}

/** The full id of `runId`, which may be a short one: the start of the id of a run in `cwd`'s project. */
async function fullRunId(host: CliReaders, runId: string, cwd: string): Promise<string> {
  if (isFullRunId(runId)) return runId;
  const project = (await runsProject(host, cwd)) ?? undefined;
  try {
    return await resolveRunIdArg(host, runId, cwd, 'refuse-outside-project', project);
  } catch (error) {
    if (!(error instanceof RunIdRefusedError)) throw error;
    throw refused('workflow get', error.refusal, {
      text: `Error: Failed to get workflow run: ${error.message}`,
    });
  }
}

/** A fact only the text shows; it is left out when it does not read. */
async function textFact<T>(
  run: WorkflowRun,
  event: string,
  what: string,
  read: () => Promise<T>
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    getLog().warn({ err: error as Error, runId: run.id }, event);
    tellOperator(`Could not read ${what} of run ${run.id}: ${(error as Error).message}`);
    return undefined;
  }
}

/** How `runGet` reads as text: the run its operation read through `reads`, with what `host` keeps of it. */
export const runGetText = (
  host: WorkflowHost,
  reads: KeptRunReader
): OperationCallText<RunGet, 'runGet'> => ({
  text: async (_result, _store, { input }) => {
    const { read } = reads.last();
    if (read.kind === 'missing') throw new Error('A missing run has no text');
    if (read.kind === 'start') return waitingStartLines(read.start).join('\n');
    const { run } = read.read;
    const transcriptPath = await textFact(
      run,
      'cli.workflow_get_transcript_failed',
      'where the transcript is',
      () => resolveRunTranscriptPath(host, run)
    );
    const noStepRan = transcriptPath
      ? await textFact(
          run,
          'cli.workflow_get_transcript_failed',
          'whether the transcript exists',
          () => readNoStepRan(run, read.read.events, transcriptPath)
        )
      : undefined;
    const artifacts = await textFact(
      run,
      'cli.workflow_get_leave_behind_failed',
      'the artifacts',
      () => readLeftArtifacts(host, run)
    );
    return runDetailLines(read, {
      transcriptPath: transcriptPath ?? null,
      noStepRan,
      artifacts,
      refusedStarts: await refusedStartLines(host, run),
      verbose: input.verbose,
    }).join('\n');
  },
});

/** The CLI host's part in `runGet`, over the reader the operation reads through. */
export const runGetHost = (
  host: WorkflowHost,
  cwd: string,
  reads: KeptRunReader
): OperationHost<RunGet, 'runGet'> => ({
  input: async input => ({ ...input, run: await fullRunId(host, input.run, cwd) }),
  // The run is shown with what could be read; the command still fails with what could not. The
  // document says it in `unread` instead.
  follow: async (_result, _flags, json) => {
    const { read } = reads.last();
    if (!json && read.kind === 'run' && read.needs.unread !== undefined)
      throw read.needs.unread.error;
    return 0;
  },
  refusal: ({ code }) => {
    if (code !== 'unknown_run') return undefined;
    const { id, read } = reads.last();
    return read.kind === 'missing' ? missingRunLines(id, read).join('\n') : undefined;
  },
  failure: error => (error instanceof RunHistoryError ? error.text : undefined),
});

/**
 * `workflow get <run-id> --events --json`: every event row of the run as stored, its providers'
 * included. False for an id that names no run, which the operation answers.
 */
export async function writeRunEvents(
  host: CliReaders,
  runId: string,
  cwd: string
): Promise<boolean> {
  const { store } = host.deps;
  const named = await readNamedRun(store, await fullRunId(host, runId, cwd));
  if (named.kind !== 'run') return false;
  const { id } = named.run;
  const events = await store.listWorkflowEvents(id);
  await writeJsonLine({ ok: true, runId: id, events });
  return true;
}
