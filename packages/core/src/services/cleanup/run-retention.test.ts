import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getArchonWorkspacesPath,
  getRunArtifactsDirForRoot,
  getRunLogPathForRoot,
  getRunWorkflowSourceDirForRoot,
} from '@archon/paths/archon-paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import type {
  DeletedWorkflowRun,
  IWorkflowStore,
  RunFilesRetention,
} from '@archon/workflows/store';
import { runRetentionPass } from './run-retention';

const roots = trackTempRoots();
const prior = Object.fromEntries(
  ['ARCHON_HOME', 'ARCHON_DOCKER', 'WORKSPACE_PATH'].map(key => [key, process.env[key]])
);
let projectRoot: string;
let otherRoot: string;

beforeEach(async () => {
  process.env.ARCHON_HOME = roots(await mkdtemp(join(tmpdir(), 'run-retention-')));
  process.env.ARCHON_DOCKER = '';
  process.env.WORKSPACE_PATH = '';
  projectRoot = join(getArchonWorkspacesPath(), 'owner', 'repo');
  otherRoot = join(getArchonWorkspacesPath(), 'owner', 'other');
});
afterEach(() => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const run = (n: number, root = projectRoot): DeletedWorkflowRun => ({
  id: id(n),
  output_root: root,
  codebase_id: null,
});

async function writeRunFiles(root: string, runId: string): Promise<string[]> {
  const artifacts = getRunArtifactsDirForRoot(root, runId);
  const source = getRunWorkflowSourceDirForRoot(root, runId);
  const log = getRunLogPathForRoot(root, runId);
  await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, 'out.txt'), 'a'.repeat(100));
  await mkdir(source, { recursive: true });
  await writeFile(join(source, 'workflow.yaml'), 'b'.repeat(100));
  await mkdir(join(root, 'logs'), { recursive: true });
  await writeFile(log, 'c'.repeat(100));
  return [artifacts, log, source];
}

/** A store whose guards already ran: it lists `retention` and claims all but `refuse`. */
function storeOf(retention: RunFilesRetention, refuse: readonly string[] = []) {
  const claims: string[][] = [];
  const store: Pick<IWorkflowStore, 'listRunFilesRetention' | 'retireRunFiles' | 'getCodebase'> = {
    listRunFilesRetention: async () => structuredClone(retention),
    retireRunFiles: async ids => {
      claims.push([...ids]);
      return {
        runs: retention.eligible.filter(r => ids.includes(r.id) && !refuse.includes(r.id)),
      };
    },
    getCodebase: async () => null,
  };
  return { store, claims };
}

test('a dry run reports per project what the pass frees, and the pass then frees it', async () => {
  const paths = [
    ...(await writeRunFiles(projectRoot, id(1))),
    ...(await writeRunFiles(projectRoot, id(2))),
    ...(await writeRunFiles(otherRoot, id(3))),
  ];
  const kept = await writeRunFiles(projectRoot, id(4));
  const { store, claims } = storeOf({
    eligible: [run(1), run(2), run(3, otherRoot)],
    kept: [{ run: run(4), reason: 'live_sub_run' }],
  });

  const dry = await runRetentionPass(store, { days: 14, apply: false });
  for (const path of [...paths, ...kept]) expect(existsSync(path)).toBe(true);
  expect(claims).toEqual([]);
  expect(dry.applied).toBe(false);
  expect(dry.kept).toEqual([{ runId: id(4), reason: 'live_sub_run' }]);
  expect(dry.projects.map(({ root, runs }) => ({ root, runs }))).toEqual([
    { root: projectRoot, runs: 2 },
    { root: otherRoot, runs: 1 },
  ]);
  expect(dry.projects.every(project => project.bytes >= project.runs * 300)).toBe(true);

  const applied = await runRetentionPass(store, { days: 14, apply: true });
  expect(claims).toEqual([[id(1), id(2), id(3)]]);
  for (const path of paths) expect(existsSync(path)).toBe(false);
  for (const path of kept) expect(existsSync(path)).toBe(true);
  expect(applied.projects).toEqual(dry.projects);
  expect(applied.failed).toEqual([]);
});

test('a run with a directory linked outside the workspace is kept whole and never claimed', async () => {
  const outside = roots(await mkdtemp(join(tmpdir(), 'run-retention-outside-')));
  const paths = await writeRunFiles(projectRoot, id(1));
  // The operator moved the project's logs elsewhere and linked them back.
  await rename(join(projectRoot, 'logs'), join(outside, 'logs'));
  await symlink(join(outside, 'logs'), join(projectRoot, 'logs'));
  const { store, claims } = storeOf({ eligible: [run(1)], kept: [] });

  const report = await runRetentionPass(store, { days: 14, apply: true });
  expect(claims).toEqual([]);
  for (const path of paths) expect(existsSync(path)).toBe(true);
  expect(report.projects).toEqual([]);
  expect(report.kept).toEqual([
    { runId: id(1), reason: 'outside_workspace', detail: expect.stringContaining(outside) },
  ]);
});

test('a failed removal is reported and the pass goes on to the other runs', async () => {
  const failing = await writeRunFiles(projectRoot, id(1));
  const freed = await writeRunFiles(projectRoot, id(2));
  const { store } = storeOf({ eligible: [run(1), run(2)], kept: [] });
  const [artifacts] = failing;

  const report = await runRetentionPass(store, {
    days: 14,
    apply: true,
    remove: async path => {
      if (path === artifacts) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      await rm(path, { recursive: true, force: true });
    },
  });
  expect(report.failed).toEqual([{ path: artifacts ?? '', error: 'EACCES: denied' }]);
  for (const path of freed) expect(existsSync(path)).toBe(false);
  expect(existsSync(artifacts ?? '')).toBe(true);
  expect(report.projects).toEqual([{ root: projectRoot, runs: 2, bytes: expect.any(Number) }]);
});

test('a run the claim refuses, resumed since it was listed, keeps its files', async () => {
  const paths = await writeRunFiles(projectRoot, id(1));
  const { store } = storeOf({ eligible: [run(1)], kept: [] }, [id(1)]);
  const report = await runRetentionPass(store, { days: 14, apply: true });
  for (const path of paths) expect(existsSync(path)).toBe(true);
  expect(report.projects).toEqual([]);
});
