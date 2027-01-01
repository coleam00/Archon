// @archon-test-isolated
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  ARTIFACT_POINTER_TYPE,
  checkQuestionArtifacts,
  validateArtifactPointers,
  type ArtifactPointer,
} from './artifact-pointer';
import type { WorkflowRun } from './schemas';

/**
 * #2453 — an artifact pointer is a run id plus a relative path. The producing node proves
 * it against its OWN run, once: this run's id, a regular file that exists under this run's
 * artifacts directory. No store is consulted; reachability and physical resolution belong
 * to the read side.
 */
describe('artifact pointers (#2453)', () => {
  let home: string;
  let outputRoot: string;
  const originalArchonHome = process.env.ARCHON_HOME;

  function makeRun(id: string, overrides?: Partial<WorkflowRun>): WorkflowRun {
    return {
      origin: { conversationId: 'conv' },
      id,
      workflow_name: 'wf',
      conversation_id: 'conv',
      parent_conversation_id: null,
      codebase_id: null,
      status: 'running',
      outcome: null,
      completed_outcome: null,
      user_message: 'msg',
      metadata: {},
      active_phase_started_at: null,
      started_at: new Date(),
      completed_at: null,
      last_activity_at: null,
      working_path: null,
      user_id: null,
      parent_run_id: null,
      adopted_from_run_id: null,
      output_root: outputRoot,
      checkout_baseline: null,
      files_retired_at: null,
      item_id: null,
      ...overrides,
    };
  }

  /** This run's artifacts directory, laid out exactly as the executor writes it. */
  function artifactsDir(runId: string): string {
    return join(outputRoot, 'artifacts', 'runs', runId);
  }

  async function writeArtifact(runId: string, relPath: string, body = 'contents'): Promise<void> {
    const full = join(artifactsDir(runId), relPath);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, body);
  }

  const pointer = (runId: string, path: string): ArtifactPointer => ({
    type: ARTIFACT_POINTER_TYPE,
    run_id: runId,
    path,
  });

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'artifact-pointer-'));
    process.env.ARCHON_HOME = home;
    outputRoot = join(home, 'workspaces', '_cwd', 'proj');
  });

  afterEach(async () => {
    await removeTempTree(home);
    if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = originalArchonHome;
  });

  describe('which run a pointer may name', () => {
    it('accepts a pointer at the current run whose target is an existing regular file', async () => {
      const current = makeRun('run-self');
      await writeArtifact('run-self', 'plan.md');

      // The run in hand is all the validation needs: no store, no lookup.
      expect(
        await validateArtifactPointers(
          { ready: true, plan: pointer('run-self', 'plan.md') },
          current
        )
      ).toBeNull();
    });

    it('rejects a pointer at any other run, even when that file exists', async () => {
      const current = makeRun('run-a');
      await writeArtifact('run-b', 'plan.md');

      const result = await validateArtifactPointers(pointer('run-b', 'plan.md'), current);

      expect(result).toContain("a result may only point at its own run's artifacts today");
      expect(result).toContain("run 'run-b'");
      expect(result).toContain("this run is 'run-a'");
    });

    it('rejects a pointer when this run never recorded its artifacts location', async () => {
      const current = makeRun('run-self', { output_root: null });

      expect(await validateArtifactPointers(pointer('run-self', 'plan.md'), current)).toContain(
        'output_root is null'
      );
    });

    it('rejects a pointer when this run recorded a location outside the Archon home', async () => {
      const current = makeRun('run-self', { output_root: join(tmpdir(), 'somewhere-else') });

      expect(await validateArtifactPointers(pointer('run-self', 'plan.md'), current)).toContain(
        'outside the Archon home directory'
      );
    });
  });

  it('rejects a recorded location in a lookalike of the home, or spelled relative to it', async () => {
    for (const output_root of [
      join(`${home}-old`, 'workspaces', '_cwd', 'proj'),
      join('workspaces', '_cwd', 'proj'),
    ]) {
      expect(
        await validateArtifactPointers(
          pointer('run-self', 'plan.md'),
          makeRun('run-self', { output_root })
        )
      ).toContain('outside the Archon home directory');
    }
  });

  describe('which paths a pointer may name', () => {
    it('rejects an absolute path', async () => {
      const current = makeRun('run-self');
      await writeArtifact('run-self', 'plan.md');

      expect(
        await validateArtifactPointers(
          pointer('run-self', join(artifactsDir('run-self'), 'plan.md')),
          current
        )
      ).toContain('must use a path relative');
    });

    it('rejects a traversal segment', async () => {
      const current = makeRun('run-self');

      expect(
        await validateArtifactPointers(pointer('run-self', '../../plan.md'), current)
      ).toContain("may not contain '..' path segments");
    });

    it('rejects a path naming the artifacts directory itself', async () => {
      const current = makeRun('run-self');
      await writeArtifact('run-self', 'plan.md');

      for (const path of ['.', './']) {
        expect(await validateArtifactPointers(pointer('run-self', path), current)).toContain(
          "resolves outside this run's artifacts directory"
        );
      }
    });

    it('rejects a NUL byte', async () => {
      const current = makeRun('run-self');

      expect(
        await validateArtifactPointers(pointer('run-self', 'plan.md\0.txt'), current)
      ).toContain('contains a NUL byte');
    });

    it('rejects a file that does not exist', async () => {
      const current = makeRun('run-self');
      await mkdir(artifactsDir('run-self'), { recursive: true });

      expect(await validateArtifactPointers(pointer('run-self', 'nope.md'), current)).toContain(
        'refers to a file that does not exist'
      );
    });

    it('rejects a directory', async () => {
      const current = makeRun('run-self');
      await writeArtifact('run-self', join('review', 'report.md'));

      expect(await validateArtifactPointers(pointer('run-self', 'review'), current)).toContain(
        'does not refer to a regular file'
      );
    });

    it('rejects an empty file, since a pointer must name evidence', async () => {
      const current = makeRun('run-self');
      await writeArtifact('run-self', join('review', 'report.md'), '');

      expect(
        await validateArtifactPointers(pointer('run-self', 'review/report.md'), current)
      ).toContain('refers to an empty file');
    });

    it('accepts a nested relative path', async () => {
      const current = makeRun('run-self');
      await writeArtifact('run-self', join('review', 'report.md'));

      expect(
        await validateArtifactPointers(pointer('run-self', 'review/report.md'), current)
      ).toBeNull();
    });
  });

  describe('where pointers are found in a value', () => {
    it('validates pointers nested in arrays and objects', async () => {
      const current = makeRun('run-self');
      await writeArtifact('run-self', 'plan.md');

      const value = {
        units: [
          { name: 'a', plan: pointer('run-self', 'plan.md') },
          { name: 'b', plan: pointer('run-self', 'missing.md') },
        ],
      };

      expect(await validateArtifactPointers(value, current)).toContain(
        'the artifact pointer at $.units[1].plan'
      );
    });

    it('rejects an object that claims the reserved tag but is not a pointer', async () => {
      const current = makeRun('run-self');

      const result = await validateArtifactPointers(
        { plan: { type: ARTIFACT_POINTER_TYPE, run_id: 'run-self' } },
        current
      );

      expect(result).toContain('$.plan is tagged');
      expect(result).toContain('An artifact pointer is');
    });

    it('tolerates extra keys beside the three engine-owned fields', async () => {
      const current = makeRun('run-self');
      await writeArtifact('run-self', 'plan.md');

      expect(
        await validateArtifactPointers(
          { plan: { ...pointer('run-self', 'plan.md'), label: 'the plan' } },
          current
        )
      ).toBeNull();
    });

    it('never resolves a root for a value carrying no pointer', async () => {
      // A run with no recorded location would reject any pointer; a value with none
      // passes without the root ever being consulted.
      const current = makeRun('run-self', { output_root: null });

      expect(
        await validateArtifactPointers(
          { ready: true, units: ['a', 'b'], nested: { type: 'plan', note: null } },
          current
        )
      ).toBeNull();
    });
  });

  describe('the files a question names', () => {
    it('says which files there is nothing to read in, and why', async () => {
      await writeArtifact('run-self', 'plan.md');
      await writeArtifact('run-self', 'empty.md', '');
      await writeArtifact('run-self', 'reports/a.md');
      const check = await checkQuestionArtifacts(
        ['plan.md', 'gone.md', 'empty.md', 'reports'].map(path => pointer('run-self', path)),
        makeRun('run-self')
      );

      expect(check).toEqual({
        artifacts: [
          pointer('run-self', 'plan.md'),
          { ...pointer('run-self', 'gone.md'), unavailable: 'missing' },
          { ...pointer('run-self', 'empty.md'), unavailable: 'empty' },
          { ...pointer('run-self', 'reports'), unavailable: 'unreadable' },
        ],
      });
    });

    it('refuses a path or a link that leads outside, and a file of another run', async () => {
      await writeArtifact('run-self', 'plan.md');
      await writeArtifact('run-b', 'plan.md');
      await symlink(join(artifactsDir('run-b'), 'plan.md'), join(artifactsDir('run-self'), 'link'));

      for (const named of [
        pointer('run-self', '../run-b/plan.md'),
        pointer('run-self', 'link'),
        pointer('run-b', 'plan.md'),
      ])
        expect(await checkQuestionArtifacts([named], makeRun('run-self'))).toEqual({
          refusal: expect.stringContaining(named.path),
        });
    });
  });
});
