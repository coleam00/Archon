/**
 * The SQL store's reads of what is recorded of starts in bulk (`IStartRecordStore`), with the
 * refusals that recorded no project placed in theirs.
 */
import type { StoredProjectIdentity } from '@archon/workflows/project-ref';
import {
  startKey,
  type IStartRecordStore,
  type RefusedStartMark,
} from '@archon/workflows/store/stop-marks';
import type { StoredRefusedStart } from '../db/refused-starts';
import { listStoredRefusedStartMarks, readStoredStartRecords } from '../db/stop-marks';
import { getWorkflowRunsByIds } from '../db/workflow-run-reads';

/** The project of a start with no run, as the list of refused starts places it. */
type ProjectOfStart = (
  start: Pick<StoredRefusedStart, 'codebaseId' | 'cwd' | 'causeCodebaseId'>
) => Promise<StoredProjectIdentity | null>;

/** `projects` makes the lookup for one read, which places many. */
export function createStartRecordReads(projects: () => ProjectOfStart): IStartRecordStore {
  /** `marks`, each in the project it is found to be in; null when there is none. */
  async function placed(marks: readonly RefusedStartMark[]): Promise<RefusedStartMark[]> {
    const records = new Map(
      (await readStoredStartRecords(marks)).map(record => [startKey(record), record])
    );
    const causeOf = (mark: RefusedStartMark): string | undefined => {
      const cause = records.get(startKey(mark))?.cause;
      return cause && 'runId' in cause ? cause.runId : undefined;
    };
    const causes = marks.flatMap(mark => causeOf(mark) ?? []);
    const codebaseOfRun = new Map(
      (await getWorkflowRunsByIds(causes)).map(run => [run.id, run.codebase_id])
    );
    const projectOf = projects();
    const inProject: RefusedStartMark[] = [];
    for (const mark of marks) {
      const project = await projectOf({
        codebaseId: null,
        cwd: records.get(startKey(mark))?.cwd ?? null,
        causeCodebaseId: codebaseOfRun.get(causeOf(mark) ?? '') ?? null,
      });
      inProject.push({ ...mark, codebaseId: project?.id ?? null });
    }
    return inProject;
  }
  return {
    listRefusedStartMarks: async spans => {
      const marks = await listStoredRefusedStartMarks(spans);
      // Almost every refusal recorded its project.
      const unplaced = marks.filter(({ codebaseId }) => codebaseId === null);
      if (unplaced.length === 0) return marks;
      const wanted = new Set(spans.map(span => span.codebaseId));
      return [
        ...marks.filter(({ codebaseId }) => codebaseId !== null),
        ...(await placed(unplaced)).filter(
          ({ codebaseId }) => wanted.has(undefined) || wanted.has(codebaseId ?? '')
        ),
      ];
    },
    readStartRecords: async starts =>
      (await readStoredStartRecords(starts)).map(({ cwd: _cwd, ...record }) => record),
  };
}
