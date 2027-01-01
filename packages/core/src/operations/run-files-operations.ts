/**
 * Reading what a run wrote: its artifacts (`archon workflow artifacts`) and its log (`archon
 * workflow logs`). The implementation of their declarations in `./operator-declarations`; the
 * operator table holds them. Where the files are, `../workflows/run-files-read` says; this module
 * owns how much of a file or a list one answer holds, and whether it is text.
 */
import {
  listRunArtifactFiles,
  readRunArtifact,
  type RunArtifactContent,
} from '@archon/paths/run-artifacts';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import { runFilesRetiredMessage } from '@archon/workflows/schemas/workflow-run';
import { z } from 'zod';
import type { NamedRunFiles, RunFilesReader } from '../workflows/run-files-read';
import { readsIntoModel } from './model-surfaces';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { unknownRunRefusal, unknownRunRefusals, unknownRunRefusalSchema } from './run-target';

/** The most of a file one answer holds where a model reads it: about 8,000 tokens of prose. */
const MODEL_PART_BYTES = 32 * 1024;
/** The most files one list names where a model reads it. */
const MODEL_LISTED_FILES = 200;
/** The longest UTF-8 character, so a part of this size always holds a whole one. */
const MAX_CHARACTER_BYTES = 4;

const runFilesRefusals = refusalSet({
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

const partInput = {
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('The byte to start at, such as the next of the part before (default: 0)'),
  limit: z
    .number()
    .int()
    .min(MAX_CHARACTER_BYTES)
    .optional()
    .describe(
      `The most bytes to read (default: the rest of the file; in chat and over MCP never more than ${String(MODEL_PART_BYTES)})`
    ),
};

/** One file, or the part of it that was asked for. */
const filePartSchema = z.object({
  runId: z.string(),
  size: z.number().describe('The size of the whole file in bytes'),
  modifiedAt: z.string(),
  offset: z
    .number()
    .describe(
      'The byte the content starts at: past the offset asked for when that was inside a character'
    ),
  next: z
    .number()
    .nullable()
    .describe(
      'The offset that reads on; null at the end of the file, and for a binary file without content'
    ),
  encoding: z
    .enum(['utf-8', 'base64', 'binary'])
    .describe(
      'How content holds the bytes. A part that is not UTF-8 text is base64, and in chat and over MCP binary: its content is left out'
    ),
  content: z.string().nullable(),
});

const listingSchema = z.object({
  kind: z.literal('listing'),
  runId: z.string(),
  artifactsDir: z
    .string()
    .describe('The folder the paths are in, on the machine that holds the files'),
  files: z.array(z.object({ path: z.string(), size: z.number(), modifiedAt: z.string() })),
  omitted: z
    .number()
    .describe(
      `How many more files there are: in chat and over MCP a list names at most ${String(MODEL_LISTED_FILES)}`
    ),
  unreadable: z
    .array(z.string())
    .describe(
      'Paths that could not be read, so what they hold is missing from files; an empty string is the folder itself'
    ),
});

type FilePart = Omit<z.infer<typeof filePartSchema>, 'runId'>;

const isContinuation = (byte: number): boolean => (byte & 0xc0) === 0x80;

/** The character `bytes` end inside of: how many of its bytes they hold, and how many they lack. */
function openCharacter(bytes: Buffer): { held: number; lacks: number } {
  for (let held = 1; held < MAX_CHARACTER_BYTES && held <= bytes.length; held++) {
    const byte = bytes[bytes.length - held];
    if (isContinuation(byte)) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > held ? { held, lacks: length - held } : { held: 0, lacks: 0 };
  }
  return { held: 0, lacks: 0 };
}

/** `bytes` as text, or undefined when they are not UTF-8 or hold a NUL byte. */
function textOf(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    // A byte order mark is kept, so that the text gives back the exact bytes.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * The part of `file` in `dir` from `offset`. It starts and ends at whole characters, so the parts
 * that `next` leads through join to the file, and an offset taken from its size alone reads text.
 */
async function readPart(
  dir: string,
  file: string,
  { offset = 0, limit = Number.POSITIVE_INFINITY }: { offset?: number; limit?: number },
  via: RecordSurface
): Promise<{ kind: 'part'; part: FilePart } | Exclude<RunArtifactContent, { kind: 'file' }>> {
  const forModel = readsIntoModel(via);
  const most = forModel ? Math.min(limit, MODEL_PART_BYTES) : limit;
  // Read with room for a character that crosses the offset, on both of its sides.
  const before = Math.min(offset, MAX_CHARACTER_BYTES - 1);
  const read = await readRunArtifact(dir, file, {
    offset: offset - before,
    length: before + MAX_CHARACTER_BYTES - 1 + most,
  });
  if (read.kind !== 'file') return read;
  const { size } = read;
  const from = read.bytes.subarray(before);
  const { lacks } = openCharacter(read.bytes.subarray(0, before));
  const inCharacter = from.length >= lacks && from.subarray(0, lacks).every(isContinuation);
  const skipped = inCharacter ? lacks : 0;
  const start = offset + skipped;
  let bytes = from.subarray(skipped, skipped + most);
  const atEnd = start + bytes.length >= size;
  if (!atEnd) bytes = bytes.subarray(0, bytes.length - openCharacter(bytes).held);
  const at = { size, modifiedAt: read.modifiedAt.toISOString(), offset: start };
  const next = atEnd ? null : start + bytes.length;
  const text = textOf(bytes);
  if (text !== undefined)
    return { kind: 'part', part: { ...at, next, encoding: 'utf-8', content: text } };
  return {
    kind: 'part',
    part: forModel
      ? { ...at, next: null, encoding: 'binary', content: null }
      : { ...at, next, encoding: 'base64', content: bytes.toString('base64') },
  };
}

/** Anyone may read a run's files, as they may read the run. */
const runFilesOperation = operationOver<{ runFiles: RunFilesReader }>();

const runArtifacts = runFilesOperation(operatorDeclarations.runArtifacts, {
  input: z
    .strictObject({
      run: z.string().min(1).describe('The full id of the run; never a prefix'),
      path: z
        .string()
        .min(1)
        .refine(path => !path.includes('\0'), 'a path holds no NUL byte')
        .optional()
        .describe(
          "The file to read, relative to the run's artifacts, as the list names it. Left out, the files are listed"
        ),
      ...partInput,
    })
    .refine(({ path, offset, limit }) => path !== undefined || (offset ?? limit) === undefined, {
      error: 'offset and limit read a part of one file: name it with path',
    }),
  result: z.discriminatedUnion('kind', [
    listingSchema,
    filePartSchema.extend({ kind: z.literal('file'), path: z.string() }),
  ]),
  refusals: {
    set: runFilesRefusals,
    codes: ['unknown_run', 'not_started', 'location_unknown', 'files_absent', 'unknown_artifact'],
  },
  run: async ({ runFiles }, { run: id, path, ...part }, _actor, via) => {
    const named = await runFiles.locate(id, 'artifacts');
    if (named.kind !== 'located') return runFilesRefusals.refuse(noRunFilesRefusal(id, named));
    const { dir } = named;
    const runId = named.run.id;
    if (path === undefined) {
      const { files, unreadable } = await listRunArtifactFiles(dir);
      const listed = readsIntoModel(via) ? files.slice(0, MODEL_LISTED_FILES) : files;
      return {
        ok: true,
        result: {
          kind: 'listing' as const,
          runId,
          artifactsDir: dir,
          files: listed.map(file => ({ ...file, modifiedAt: file.modifiedAt.toISOString() })),
          omitted: files.length - listed.length,
          unreadable: unreadable.map(entry => entry.path),
        },
      };
    }
    const unknown = (message: string) =>
      runFilesRefusals.refuse({ code: 'unknown_artifact', message } as const);
    const read = await readPart(dir, path, part, via);
    switch (read.kind) {
      case 'part':
        return { ok: true, result: { kind: 'file' as const, runId, path, ...read.part } };
      case 'missing':
        return unknown(`Run ${runId} has no artifact '${path}'. Leave out path to list its files.`);
      case 'directory':
        return unknown(`'${path}' is a directory. Leave out path to list the run's files.`);
      case 'outside':
        return unknown(`'${path}' leads outside the artifacts of run ${runId}.`);
      case 'unreadable':
        throw new Error(`Could not read artifact '${path}' of run ${runId}`, { cause: read.error });
    }
  },
});

const runLog = runFilesOperation(operatorDeclarations.runLog, {
  input: z.strictObject({
    run: z.string().min(1).describe('The full id of the run; never a prefix'),
    ...partInput,
  }),
  result: filePartSchema,
  refusals: {
    set: runFilesRefusals,
    codes: ['unknown_run', 'not_started', 'location_unknown', 'files_absent'],
  },
  run: async ({ runFiles }, { run: id, ...part }, _actor, via) => {
    const named = await runFiles.locate(id, 'log');
    if (named.kind !== 'located') return runFilesRefusals.refuse(noRunFilesRefusal(id, named));
    const { run, dir, file } = named;
    const read = await readPart(dir, file, part, via);
    switch (read.kind) {
      case 'part':
        return { ok: true, result: { runId: run.id, ...read.part } };
      case 'unreadable':
        throw new Error(`Could not read the log of run ${run.id}`, { cause: read.error });
      // Gone since it was located, or what has its name is not the log Archon wrote.
      default:
        return runFilesRefusals.refuse(noRunFilesRefusal(id, { kind: 'absent', run }));
    }
  },
});

/** The reads of what a run wrote; entries on the operator table. */
export const runFilesOperationEntries = { runArtifacts, runLog } as const;
