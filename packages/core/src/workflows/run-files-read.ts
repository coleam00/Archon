/**
 * Where one run's artifacts directory and log are, or why there is nothing to read: the one step
 * from a run to its files, for the operator operations, the server's routes and the CLI. What the
 * directory holds and the bytes of a file are `@archon/paths/run-artifacts`'s.
 */
import { basename, dirname } from 'node:path';
import {
  getRunArtifactsDirForRoot,
  getRunLogPathForRoot,
  resolveRunStorageRoot,
} from '@archon/paths';
import { resolveRunArtifact } from '@archon/paths/run-artifacts';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowStoreReader } from '@archon/workflows/store-reader';
import type { WorkflowHostRecordsReader } from './host-store';
import { type NamedRun, readNamedRun } from './start-state';

export interface RunFilesDeps {
  store: WorkflowStoreReader;
  codebases: Pick<WorkflowHostRecordsReader['codebases'], 'getCodebase'>;
}

export interface RunFileLocations {
  artifactsDir: string;
  logPath: string;
}

/**
 * Where `run`'s files are, whether or not they exist. Null when the run recorded no output root
 * and its project does not give one: a reader says so, as an empty list must mean the run wrote
 * nothing (#2200).
 */
export async function locateRunFiles(
  codebases: RunFilesDeps['codebases'],
  run: Pick<WorkflowRun, 'id' | 'codebase_id' | 'output_root'>
): Promise<RunFileLocations | null> {
  const codebase = run.codebase_id ? await codebases.getCodebase(run.codebase_id) : null;
  const root = resolveRunStorageRoot(run, codebase);
  if (root === null) return null;
  return {
    artifactsDir: getRunArtifactsDirForRoot(root, run.id),
    logPath: getRunLogPathForRoot(root, run.id),
  };
}

/** What a full id gives a reader of files: where they are, or why there are none to read. */
export type NamedRunFiles =
  | { kind: 'located'; run: WorkflowRun; dir: string; file: string }
  | { kind: 'waiting' }
  | Extract<NamedRun, { kind: 'missing' }>
  | { kind: 'location_unknown'; run: WorkflowRun }
  /** Retention retired them, though some may be left, or they are not on disk. */
  | { kind: 'absent'; run: WorkflowRun };

/** Finds the files of the run an id names. A surface holds one over its stores. */
export interface RunFilesReader {
  /**
   * The artifacts directory, with `file` empty, or the log as a `file` in its `dir`. The
   * directory is made as the run starts, so an empty one means that the run wrote nothing.
   */
  locate(id: string, which: 'artifacts' | 'log'): Promise<NamedRunFiles>;
}

export function runFilesReader({ store, codebases }: RunFilesDeps): RunFilesReader {
  return {
    async locate(id, which) {
      const named = await readNamedRun(store, id);
      if (named.kind === 'missing') return named;
      if (named.kind !== 'run') return { kind: 'waiting' };
      const { run } = named;
      // A record without the key was written before retention existed.
      if (run.files_retired_at != null) return { kind: 'absent', run };
      const located = await locateRunFiles(codebases, run);
      if (located === null) return { kind: 'location_unknown', run };
      const { artifactsDir, logPath } = located;
      const [dir, file] =
        which === 'log' ? [dirname(logPath), basename(logPath)] : [artifactsDir, ''];
      const { kind } = await resolveRunArtifact(dir, file);
      return kind === 'missing' ? { kind: 'absent', run } : { kind: 'located', run, dir, file };
    },
  };
}
