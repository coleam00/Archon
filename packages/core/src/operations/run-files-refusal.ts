/**
 * Why a run's files are not read, in the words every reader of them uses: the operations
 * (`./run-files-operations`) and the server's raw download of one artifact.
 */
import { runFilesRetiredMessage } from '@archon/workflows/schemas/workflow-run';
import { z } from 'zod';
import type { NamedRunFiles } from '../workflows/run-files-read';
import { inputInvalidRefusalSchema, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { unknownRunRefusal, unknownRunRefusals, unknownRunRefusalSchema } from './run-target';

/** What `runArtifacts` and `runLog` refuse with. */
export const runFilesRefusals = refusalSet({
  name: 'RunRefusal',
  schema: z.discriminatedUnion('code', [
    unknownRunRefusalSchema,
    z.object({ code: z.literal('not_started'), message: z.string() }),
    z.object({ code: z.literal('location_unknown'), message: z.string() }),
    z.object({ code: z.literal('files_absent'), message: z.string() }),
    z.object({ code: z.literal('unknown_artifact'), message: z.string() }),
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    ...unknownRunRefusals,
    not_started: {
      kind: 'conflict',
      meaning: 'The id is of a start that still waits, so it has no files yet.',
    },
    location_unknown: {
      kind: 'conflict',
      meaning:
        "Where the run's files are is not known: it recorded no place, and its project gives none.",
    },
    files_absent: {
      kind: 'conflict',
      meaning:
        'The files are not there. The message says whether retention removed them. It never means that the run wrote nothing.',
    },
    unknown_artifact: {
      kind: 'unknown',
      meaning:
        "The path is no file of the run: nothing is there, or a directory, or it leaves the run's files.",
    },
  },
});

/** Why `named`, read by `id`, has no files to read. */
export function noRunFilesRefusal(id: string, named: Exclude<NamedRunFiles, { kind: 'located' }>) {
  switch (named.kind) {
    case 'missing':
      return unknownRunRefusal(id, named);
    case 'waiting':
      return {
        code: 'not_started',
        message: `Start '${id}' has no run yet, so there are no files to read. ${operatorDeclarations.runGet.name} says what it waits for.`,
      } as const;
    case 'location_unknown':
      return {
        code: 'location_unknown',
        message: `Archon could not resolve where the files of run ${named.run.id} are; its project may no longer be registered. This does not mean that the run wrote nothing.`,
      } as const;
    case 'absent':
      return {
        code: 'files_absent',
        message:
          runFilesRetiredMessage(named.run) ??
          `The files of run ${named.run.id} are not on disk: the run has not written them yet, or they were deleted.`,
      } as const;
  }
}
