import { mkdir, rm } from 'fs/promises';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { getArchonTempPath } from '@archon/paths';
import type { WorkflowSourceConfig } from '../schemas/workflow-run';
import { captureWorkflowSource, type CaptureFile } from './capture';
import { capturedSourceRoots, type CapturedWorkflowSourceRoots } from './roots';
import { getLog } from './log';

/** A capture taken into the Archon temp folder for one check, removed by `dispose`. */
export interface ScratchCapture {
  roots: CapturedWorkflowSourceRoots;
  /** Where `file` sits in the capture, when one was laid in. */
  file?: string;
  dispose(): Promise<void>;
}

/**
 * Capture the workflow source of `sourceRoot` into a temporary folder, the same copy a
 * run start takes, so a check reads exactly what a run would. A null `sourceRoot` (no
 * project) captures an empty project beside the home, installed and bundled scopes.
 * Throws when the capture fails, after removing what it wrote.
 */
export async function scratchCapture(opts: {
  sourceRoot: string | null;
  sourceConfig: WorkflowSourceConfig;
  file?: CaptureFile;
}): Promise<ScratchCapture> {
  const scratchRoot = join(getArchonTempPath(), `scratch-source-${randomUUID()}`);
  const dispose = (): Promise<void> =>
    rm(scratchRoot, { recursive: true, force: true }).catch((error: unknown) => {
      getLog().warn(
        { scratchRoot, error: error instanceof Error ? error.message : String(error) },
        'workflow.scratch_capture_dispose_failed'
      );
    });
  try {
    let sourceRoot = opts.sourceRoot;
    if (sourceRoot === null) {
      sourceRoot = join(scratchRoot, 'empty-project');
      await mkdir(sourceRoot, { recursive: true });
    }
    const { sourceConfig } = opts;
    const capture = await captureWorkflowSource({
      sourceRoot,
      captureRoot: join(scratchRoot, 'capture'),
      ...(sourceConfig.command_folder !== undefined
        ? { commandFolder: sourceConfig.command_folder }
        : {}),
      sourceConfig,
      ...(opts.file ? { file: opts.file } : {}),
    });
    return {
      roots: capturedSourceRoots(capture.anchor),
      ...(capture.file !== undefined ? { file: capture.file } : {}),
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
