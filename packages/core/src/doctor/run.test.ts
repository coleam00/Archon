// @archon-test-isolated
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerSecret } from '@archon/paths/credential-redaction';
import { removeTempTree } from '@archon/paths/test-utils';
import { setPlatformPolicies } from '../platforms/registry';
import { type DoctorDeps, doctorChecks, runDoctor } from './run';

const savedCwd = process.cwd();
const savedHome = process.env.ARCHON_HOME;
let root: string;
let project: string;

// The process stands in a project whose config and workflow are wrong, as a server could.
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-doctor-run-')));
  project = join(root, 'project');
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  await writeFile(join(project, '.archon/config.yaml'), 'projectTypoKey: 1\n');
  await writeFile(
    join(project, '.archon/workflows/project-broken.yaml'),
    'name: project-broken\ndescription: Fixture\nnodes:\n  - id: invalid\n'
  );
  process.env.ARCHON_HOME = join(root, 'home');
  setPlatformPolicies([]);
  process.chdir(project);
});

afterAll(async () => {
  process.chdir(savedCwd);
  if (savedHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = savedHome;
  await removeTempTree(root);
});

const noRecords = () => Promise.reject(new Error('no check here needs the records'));
const deps = (folder?: DoctorDeps['folder']): DoctorDeps => ({
  host: { readHolds: noRecords, openRecords: noRecords, forgeCredentialEnv: noRecords },
  actor: { kind: 'operator' },
  env: process.env,
  version: '1.2.3',
  folder,
});

/** The rows that depend on the files of a folder, by check. */
async function fileRows(from: DoctorDeps) {
  const ids = ['config-files', 'workflow-files', 'target-repo-env', 'archon-skill'];
  const all = doctorChecks(from);
  const { checks } = await runDoctor(
    from,
    Object.fromEntries(
      Object.entries(all).filter(([id]) => [...ids, 'folder-project', 'project-files'].includes(id))
    )
  );
  return Object.fromEntries(checks.map(({ check, ...row }) => [check, row]));
}

test("without a folder, the process's own folder is not read and what needs one is not checked", async () => {
  const rows = await fileRows(deps());
  expect(rows).toMatchObject({
    'config-files': { status: 'pass' },
    'workflow-files': { status: 'pass' },
    'target-repo-env': { status: 'not_checked' },
    'archon-skill': { status: 'not_checked' },
    'folder-project': { status: 'not_checked' },
    'project-files': { status: 'not_checked' },
  });
});

test('with that folder, doctor reports what is wrong in it', async () => {
  const cwdEnvStrip = { cwd: project, files: [], keys: [], installKeys: [], telemetryKeys: [] };
  const rows = await fileRows(deps({ cwd: project, cwdEnvStrip, bundledSkillFiles: {} }));
  expect(rows['config-files']).toMatchObject({
    status: 'warn',
    message: expect.stringContaining('projectTypoKey'),
  });
  expect(rows['workflow-files']).toMatchObject({
    status: 'fail',
    message: expect.stringContaining('project-broken.yaml'),
  });
  expect(Object.values(rows).map(({ status }) => status)).not.toContain('not_checked');
  expect(rows).not.toHaveProperty('project-files');
});

test('a secret in what a check throws or answers is not in the report', async () => {
  const secret = 'doctor-run-secret-value';
  registerSecret(secret);
  const report = await runDoctor(deps(), {
    throws: () => Promise.reject(new Error(`login ${secret} refused`)),
    answers: () => ({ label: 'Answer', status: 'warn', message: `token ${secret} expired` }),
  });
  expect(report).toMatchObject({ healthy: false, version: '1.2.3' });
  expect(JSON.stringify(report)).not.toContain(secret);
});
