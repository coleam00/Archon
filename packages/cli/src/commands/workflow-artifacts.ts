import { join } from 'node:path';
import { listRunArtifacts, readRunArtifact } from '@archon/paths/run-artifacts';
import type { Refusal } from '@archon/core/operations/operation';
import type { CliReaders } from '../utils/command-host';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { writeJsonLine, writeStderr, writeStdout } from '../utils/stdout';
import { findRunArtifactsDir } from './workflow-inspect';
import { type CommandRefused, type RefusalCode, refused } from '../utils/print-refusal';
import { getLog, RunIdRefusedError } from './workflow-shared';
import { readWaitingStart } from '@archon/core/workflows/waiting-start-read';
import { waitingStartLines } from './queued-start-text';
import { missingRunRefusal, readRunTarget, type RunTarget } from './run-target';
import type { PlainExit } from '../utils/exit-codes';
import { WrongUse } from '../utils/wrong-use';

interface ArtifactsOptions {
  json?: boolean;
  cwd?: string;
}

/** A refusal about `runId`, whose text is its message alone. */
const refuse = (
  runId: string,
  refusal: Refusal & { code: RefusalCode<'workflow artifacts'> }
): CommandRefused =>
  refused('workflow artifacts', refusal, { beside: { runId }, text: refusal.message });

/** Exits 1. Under `--json` it is one `{ ok: false }` document on stdout; otherwise one stderr line. */
async function fail(json: boolean | undefined, error: string, runId?: string): Promise<1> {
  if (json) await writeJsonLine({ ok: false, runId, error });
  else await writeStderr(`${error}\n`);
  return 1;
}

/**
 * `archon workflow artifacts <run-id> [path]`: list a run's artifact files, or
 * print one. Read-only and serverless; the run id resolves like `workflow get`.
 * `args` are the positionals after `artifacts`.
 */
export async function workflowArtifactsCommand(
  host: CliReaders,
  args: string[],
  opts: ArtifactsOptions
): Promise<PlainExit> {
  const [runId, path] = args;
  if (!runId || args.length > 2) throw new WrongUse();
  const resolved = await resolveArtifactsRun(host, runId, opts);
  if (typeof resolved === 'number') return resolved;
  return path === undefined
    ? listArtifacts(resolved.run, resolved.artifactsDir, opts.json)
    : readArtifact(resolved.run, resolved.artifactsDir, path, opts.json);
}

async function resolveArtifactsRun(
  host: CliReaders,
  runId: string,
  opts: ArtifactsOptions
): Promise<{ run: WorkflowRun; artifactsDir: string } | PlainExit> {
  let target: Extract<RunTarget, { kind: 'run' | 'missing' }> | { kind: 'waiting'; text: string };
  let artifactsDir: string | null = null;
  let id = runId;
  try {
    const read = await readRunTarget(host, runId, opts.cwd);
    if (read.kind === 'run') {
      ({ id } = read.run);
      artifactsDir = await findRunArtifactsDir(host, read.run);
    }
    target =
      read.kind === 'run' || read.kind === 'missing'
        ? read
        : {
            kind: 'waiting',
            text: waitingStartLines(await readWaitingStart(host.deps.store, read)).join('\n'),
          };
  } catch (error) {
    if (error instanceof RunIdRefusedError) throw refuse(runId, error.refusal);
    getLog().error({ err: error as Error, runId: id }, 'cli.workflow_artifacts_failed');
    return fail(opts.json, (error as Error).message, id);
  }
  if (target.kind === 'missing') throw refuse(runId, missingRunRefusal(runId, target));
  if (target.kind === 'waiting') throw refuse(runId, { code: 'not_started', message: target.text });
  const { run } = target;
  // An empty list must mean the run wrote nothing, never that its location is unknown.
  if (!artifactsDir) {
    return fail(
      opts.json,
      `Artifacts not available: could not resolve the output location of run ${run.id}`,
      run.id
    );
  }
  return { run, artifactsDir };
}

async function listArtifacts(
  run: WorkflowRun,
  artifactsDir: string,
  json: boolean | undefined
): Promise<PlainExit> {
  const listing = await listRunArtifacts(artifactsDir, { engineFiles: 'count' });
  const { paths: files, engineFiles: internalFiles } = listing;
  const unreadable = listing.unreadable.map(({ path }) => path);
  if (json) {
    await writeJsonLine({
      runId: run.id,
      artifactsDir,
      files,
      internalFiles,
      unreadable,
    });
    return 0;
  }
  const lines = [`Artifacts for run ${run.id} (${artifactsDir}):`];
  if (files.length === 0) lines.push('  No artifact files.');
  for (const file of files) lines.push(`  - ${file}`);
  if (internalFiles > 0) {
    lines.push(`  Engine-internal artifact files (not listed): ${String(internalFiles)}`);
  }
  for (const dir of unreadable) {
    lines.push(`  Unreadable artifact directory: ${dir === '' ? '$ARTIFACTS_DIR' : dir}`);
  }
  await writeStdout(`${lines.join('\n')}\n`);
  return 0;
}

async function readArtifact(
  run: WorkflowRun,
  artifactsDir: string,
  path: string,
  json: boolean | undefined
): Promise<PlainExit> {
  const bytes = await readContainedFile(run, artifactsDir, path, json);
  if (typeof bytes === 'number') return bytes;
  if (!json) {
    await writeStdout(bytes);
    return 0;
  }
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return fail(
      json,
      `${path} is not UTF-8 text; read it without --json or at ${join(artifactsDir, path)}`,
      run.id
    );
  }
  await writeJsonLine({ runId: run.id, path, content });
  return 0;
}

async function readContainedFile(
  run: WorkflowRun,
  artifactsDir: string,
  path: string,
  json: boolean | undefined
): Promise<Buffer | PlainExit> {
  const artifact = await readRunArtifact(artifactsDir, path);
  const unknown = (message: string): CommandRefused =>
    refuse(run.id, { code: 'unknown_artifact', message });
  switch (artifact.kind) {
    case 'file':
      return artifact.bytes;
    case 'outside':
      throw unknown(`Artifact path is outside run ${run.id}'s artifacts: ${path}`);
    case 'directory':
      throw unknown(`${path} is a directory; list with archon workflow artifacts ${run.id}`);
    case 'missing':
      throw unknown(`Artifact not found: ${path}`);
    case 'unreadable':
      getLog().error({ err: artifact.error, runId: run.id }, 'cli.workflow_artifacts_failed');
      return fail(json, `Could not read artifact ${path}: ${artifact.error.message}`, run.id);
  }
}
