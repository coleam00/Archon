import type { ArchonBuild } from '@archon/git/archon-build';
import { mergeRunMetadata } from './merge-run-metadata';
import { resumeTransition } from '../resume-transition';
import type { WorkflowRun } from '../schemas/workflow-run';
import type { WorkflowEventInput } from '../store';

export function resumeRun(
  run: WorkflowRun,
  build: ArchonBuild,
  record: (input: WorkflowEventInput) => void,
  workingPath?: string
): WorkflowRun {
  const { metadataPatch, events } = resumeTransition(run, build);
  run.metadata = mergeRunMetadata(run.metadata, metadataPatch);
  for (const event of events) record(event);
  run.status = 'running';
  run.working_path ??= workingPath ?? null;
  run.completed_at = null;
  run.active_phase_started_at = new Date();
  run.last_activity_at = run.active_phase_started_at;
  return structuredClone(run);
}
