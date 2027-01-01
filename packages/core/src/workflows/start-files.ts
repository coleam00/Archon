/**
 * The files sent with the chat message that made a start: where they are kept, what they are
 * called there, and how the run is told of them.
 *
 * They are in the artifacts folder of the start's own run (`message-files/`), which exists as
 * long as the run's files do and has the same path inside a container. The start records which
 * files it needs (`startOverrides.files`), so a start that waits or is retried either has them
 * when it is prepared or is refused.
 */
import { access, copyFile, mkdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createLogger } from '@archon/paths';
import { isMissingPathError } from '@archon/paths/missing-path';
import type { JsonValue } from '@archon/workflows/output-ref';
import { resolveProjectPaths } from '@archon/workflows/run-paths';
import type { StartOverrides } from '@archon/workflows/schemas/start-overrides';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { messageInput } from '@archon/workflows/workflow-inputs';
import type { Codebase } from '../schemas/codebase';
import type { AttachedFile } from '../types';
import { StartRefusedError } from './start-refused-error';

const log = createLogger('start-files');

type RecordedFiles = NonNullable<StartOverrides['files']>;
type PathDeps = Parameters<typeof resolveProjectPaths>[0];
type Project = Pick<Codebase, 'id' | 'default_cwd'>;

/** The artifacts folder of the run that start `startId` becomes, and its message files' folder. */
async function foldersOf(
  deps: PathDeps,
  project: Project,
  startId: string
): Promise<{ artifactsDir: string; folder: string }> {
  const { artifactsDir, identityFaulted } = await resolveProjectPaths(
    deps,
    project.default_cwd,
    startId,
    project.id
  );
  // The paths are then a guess, and the run may look elsewhere.
  if (identityFaulted)
    throw new Error("The project's folder could not be read from the store. Try again.");
  return { artifactsDir, folder: join(artifactsDir, 'message-files') };
}

/**
 * Copy `attached` into the folder of start `startId`, then `record` the start with them. The
 * copies come first, because any drain may run the start as soon as it is recorded. When a copy
 * or the record fails, the copies are removed and it throws. Each copy's name starts with a
 * number, so two files of one name stay apart and no name leads out of the folder.
 */
export async function recordWithFiles<T>(
  deps: PathDeps,
  project: Project,
  startId: string,
  attached: readonly AttachedFile[],
  record: (files: RecordedFiles | undefined) => Promise<T>
): Promise<T> {
  if (attached.length === 0) return record(undefined);
  const { artifactsDir, folder } = await foldersOf(deps, project, startId);
  try {
    await mkdir(folder, { recursive: true });
    const names: string[] = [];
    for (const [index, file] of attached.entries()) {
      const name = `${String(index + 1)}-${basename(file.name)}`;
      try {
        await copyFile(file.path, join(folder, name));
      } catch (error) {
        throw new Error(
          `The file '${file.name}' sent with the message could not be copied for the run, so nothing was started: ${(error as Error).message}`,
          { cause: error }
        );
      }
      names.push(name);
    }
    return await record({ startId, names });
  } catch (error) {
    // The run does not exist, so the folder holds nothing else.
    await rm(artifactsDir, { recursive: true, force: true }).catch((err: unknown) => {
      log.warn({ err, startId }, 'start_files.remove_failed');
    });
    throw error;
  }
}

/**
 * Put the recorded files in the folder of start `startId`, and return it. A retry's are copied
 * from the refused start's folder. Throws when one is gone, which refuses the start.
 */
async function readyFiles(
  deps: PathDeps,
  project: Project,
  startId: string,
  files: RecordedFiles
): Promise<string> {
  const { folder } = await foldersOf(deps, project, startId);
  const from =
    files.startId === startId ? folder : (await foldersOf(deps, project, files.startId)).folder;
  await mkdir(folder, { recursive: true });
  for (const name of files.names) {
    try {
      // A retry prepared before has its copies, also when the refused start's are gone by now.
      if (from !== folder)
        await copyFile(join(from, name), join(folder, name)).catch((error: unknown) => {
          if (!isMissingPathError(error)) throw error;
        });
      await access(join(folder, name));
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      throw new StartRefusedError(
        `The file '${name}' sent with the message is gone. Send the message with its files again.`,
        { cause: error }
      );
    }
  }
  return folder;
}

/**
 * The message and inputs of a start that is being prepared, with the names and folder of its
 * files added to the message and to the input the message fills (`from: message`), however that
 * input got its value. Unchanged for a start without files. Called once the inputs are checked,
 * so files alone are never taken for a message the workflow requires.
 */
export async function tellOfFiles(
  deps: PathDeps,
  project: Project,
  startId: string,
  files: RecordedFiles | undefined,
  workflow: Pick<ResolvedWorkflow, 'inputs'>,
  told: { message: string; inputs: Record<string, JsonValue> }
): Promise<{ message: string; inputs: Record<string, JsonValue> }> {
  if (files === undefined) return told;
  const folder = await readyFiles(deps, project, startId, files);
  const list = files.names.map(name => `- ${name}`).join('\n');
  const note = `Files sent with this message, in ${folder}:\n${list}`;
  const noted = (text: string): string => (text.trim() === '' ? note : `${text}\n\n${note}`);
  const message = noted(told.message);
  const input = messageInput(workflow.inputs);
  if (input === undefined) return { message, inputs: told.inputs };
  const value = told.inputs[input.name] ?? input.spec.default ?? '';
  return {
    message,
    inputs:
      typeof value === 'string' ? { ...told.inputs, [input.name]: noted(value) } : told.inputs,
  };
}
