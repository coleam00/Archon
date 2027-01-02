import { getPluginsPath } from '@archon/paths';
import { scanReceipts } from '@archon/plugin-manifest/store';
import { loadConfig } from '@archon/core/config/config-loader';
import {
  formatFixtureReport,
  ignoredFixtureLines,
  NoFixturesError,
  runFixtures,
} from '@archon/workflows/fixture-runner';
import { resolveWorkflowName, suggestWorkflowNames } from '@archon/workflows/router';
import { workflowSourceConfigFrom } from '@archon/workflows/run-source';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import type { WorkflowSourceRoots } from '@archon/workflows/workflow-source';
import { messageInput } from '@archon/workflows/workflow-inputs';
import type {
  WorkflowLoadError,
  WorkflowLoadResult,
  WorkflowWithSource,
} from '@archon/workflows/schemas/workflow';
import { createCliCommandHost } from '../utils/command-host';
import { writeJsonLine, writeStderr, writeStdout } from '../utils/stdout';
import { resolveDryRunEnvironment } from './workflow-dry-run';
import type { PlainExit } from '../utils/exit-codes';
import { refused } from '../utils/print-refusal';

/**
 * Load workflows from the DISCOVERY root with standardized error handling.
 *
 * The root passed here owns both the workflow files and the `defaults:` /
 * `commands.folder` settings that govern how they are discovered — a workflow's own
 * checkout decides which command folder its command nodes name. What the run then DOES
 * is governed separately by the target's config, loaded inside `executeWorkflow`.
 */
/** `config` is how the project's config is read; `roots` is where source is read, by default `cwd` live. */
export async function loadWorkflows(
  cwd: string,
  config: typeof loadConfig = loadConfig,
  roots?: WorkflowSourceRoots
): Promise<WorkflowLoadResult> {
  try {
    // Home-scoped workflows at ~/.archon/workflows/ are discovered automatically —
    // no option needed since the discovery helper reads them unconditionally.
    return await discoverWorkflowsWithConfig(cwd, config, roots);
  } catch (error) {
    const err = error as Error;
    throw new Error(
      `Error loading workflows: ${err.message}\nHint: Check permissions on .archon/workflows/ directory.`
    );
  }
}

export interface WorkflowJsonEntry {
  name: string;
  description: string;
  descriptionTruncated: boolean;
  provider?: string;
  /** A model ref, or a preference list of `@alias` refs ending in a tier or model id. */
  model?: string | readonly string[];
  /** Reasoning depth — the one spelling, on every provider that has one (#2556). */
  effort?: string;
  webSearchMode?: string;
  /** Keys the workflow's YAML declares that the engine drops (#2213). */
  parseWarnings?: string[];
  /** The message a start needs or takes, when a declared input is filled by it. */
  message?: { input: string; required: boolean; description?: string };
  /** Why the workflow is deprecated: its pack's `deprecated:` message, else its own. */
  deprecated?: string;
}

function messageOf(workflow: WorkflowWithSource['workflow']): WorkflowJsonEntry['message'] {
  const input = messageInput(workflow.inputs);
  if (input === undefined) return undefined;
  const { required, description } = input.spec;
  return {
    input: input.name,
    required: required === true,
    ...(description === undefined ? {} : { description }),
  };
}

function deprecationOf(workflow: WorkflowWithSource['workflow']): string | undefined {
  return workflow.pack?.deprecated ?? workflow.deprecated?.message;
}

const WORKFLOW_DESCRIPTION_PREVIEW_LIMIT = 160;
export const WORKFLOW_DESCRIPTION_TRUNCATION_MARKER = ' [truncated]';

interface WorkflowDescriptionProjection {
  description: string;
  truncated: boolean;
}

export function projectWorkflowDescription(
  description: string,
  full: boolean
): WorkflowDescriptionProjection {
  if (full || Array.from(description).length <= WORKFLOW_DESCRIPTION_PREVIEW_LIMIT) {
    return { description, truncated: false };
  }

  const normalized = description.trim().replace(/\s+/gu, ' ');
  const codePoints = Array.from(normalized);
  if (codePoints.length <= WORKFLOW_DESCRIPTION_PREVIEW_LIMIT) {
    return { description: normalized, truncated: true };
  }

  const firstSentenceEnd = codePoints
    .slice(0, WORKFLOW_DESCRIPTION_PREVIEW_LIMIT)
    .findIndex(character => character === '.' || character === '?' || character === '!');
  if (firstSentenceEnd !== -1) {
    return {
      description: codePoints.slice(0, firstSentenceEnd + 1).join(''),
      truncated: true,
    };
  }

  let preview = codePoints.slice(0, WORKFLOW_DESCRIPTION_PREVIEW_LIMIT);
  if (codePoints[WORKFLOW_DESCRIPTION_PREVIEW_LIMIT] !== ' ') {
    const lastWordBoundary = preview.lastIndexOf(' ');
    if (lastWordBoundary > 0) preview = preview.slice(0, lastWordBoundary);
  }
  return { description: preview.join(''), truncated: true };
}

async function reportUnavailablePlugins(): Promise<void> {
  // For `--json`, where the line plugin discovery prints for each is silent.
  // Discovery reports scan failures alongside any independently loaded workflows.
  const scan = await scanReceipts(getPluginsPath()).catch(() => undefined);
  if (!scan) return;
  const { broken } = scan;
  for (const entry of broken) {
    if (entry.unavailableReason) await writeStderr(`${entry.message}\n`);
  }
}

export interface WorkflowListOptions {
  json?: boolean;
  name?: string;
  full?: boolean;
}

/**
 * Run every declared dry-run fixture and report per-fixture pass/fail (#2772).
 *
 * Read-only by construction — the only execution path is `dryRunWorkflow`, so no
 * run state is created and no provider is contacted. Returns the process exit code:
 * 0 when everything passes (including the nothing-declared case), 1 when any fixture
 * fails or a workflow cannot load. An explicitly named target that has none is refused.
 */
export async function workflowTestCommand(
  invokingCwd: string,
  target: string | undefined,
  options: { json?: boolean } = {}
): Promise<PlainExit> {
  const { resolveDiscoveryCwd } = await import('../utils/project-cwd');
  const cwd = await resolveDiscoveryCwd(invokingCwd);
  if (options.json) await reportUnavailablePlugins();
  const { workflows, errors } = await loadWorkflows(cwd);
  // The fixture runner freezes this repo's source before executing anything, exactly as
  // `workflow run` does, and this config decides which directories get frozen. A malformed
  // one would silently narrow that set, so it fails here instead; `loadConfig` returns
  // defaults when there is simply no config file.
  const config = await loadConfig(cwd).catch((error: unknown) => {
    throw new Error(
      `Cannot read the workflow source configuration in ${cwd}: ${(error as Error).message}`
    );
  });
  let report: Awaited<ReturnType<typeof runFixtures>>;
  try {
    report = await runFixtures({
      workflows,
      cwd,
      targetCwd: invokingCwd,
      sourceConfig: workflowSourceConfigFrom(config),
      config,
      resolveExecConfig: async () =>
        resolveDryRunEnvironment(await createCliCommandHost(), invokingCwd, config),
      ...(target !== undefined ? { target } : {}),
    });
  } catch (error) {
    if (error instanceof NoFixturesError) throw noFixtures(error.message, errors);
    if (errors.length === 0) throw error;
    await writeFixtureFailure(error, errors, options.json);
    return 1;
  }

  if (options.json) {
    for (const line of ignoredFixtureLines(report.ignored)) await writeStderr(`${line}\n`);
    await writeJsonLine({
      results: report.results.map(r => ({
        ...r,
        missingStubs: [...r.missingStubs],
        toleratedMissingStubs: [...r.toleratedMissingStubs],
        unusedStubs: [...r.unusedStubs],
      })),
      passed: report.passed,
      failed: report.failed,
      errors: workflowLoadErrorsJson(errors),
    });
  } else {
    await writeStdout(`${formatFixtureReport(report)}\n${formatFixtureLoadErrors(errors)}`);
  }

  if (
    errors.length > 0 ||
    report.failed > 0 ||
    (target !== undefined && report.results.length === 0)
  ) {
    return 1;
  }
  return 0;
}

function workflowLoadErrorsJson(errors: readonly WorkflowLoadError[]) {
  return errors.map(e => ({ filename: e.filename, error: e.error, errorType: e.errorType }));
}

function formatFixtureLoadErrors(errors: readonly WorkflowLoadError[]): string {
  if (errors.length === 0) return '';
  return `\n${errors.length} workflow(s) failed to load:\n\n${errors
    .map(error => `  ${error.filename}: ${error.error}\n`)
    .join('')}`;
}

/** The refusal of a target with no fixtures, with the workflows that did not load, if any. */
function noFixtures(message: string, errors: readonly WorkflowLoadError[]) {
  return refused(
    'workflow test',
    { code: 'no_fixtures', message },
    errors.length === 0
      ? {}
      : {
          beside: { errors: workflowLoadErrorsJson(errors) },
          text: `Error: ${message}\n${formatFixtureLoadErrors(errors)}`.trimEnd(),
          to: 'stdout',
        }
  );
}

async function writeFixtureFailure(
  error: unknown,
  errors: readonly WorkflowLoadError[],
  json: boolean | undefined
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  if (json) {
    await writeJsonLine({ ok: false, error: message, errors: workflowLoadErrorsJson(errors) });
  } else {
    await writeStdout(`Error: ${message}\n${formatFixtureLoadErrors(errors)}`);
  }
}

function selectWorkflowEntries(
  workflowEntries: readonly WorkflowWithSource[],
  errors: readonly WorkflowLoadError[],
  name: string | undefined
): readonly WorkflowWithSource[] {
  if (name !== undefined) {
    const workflow = resolveWorkflowName(
      name,
      workflowEntries.map(entry => entry.workflow)
    );
    if (workflow === undefined) {
      const suggestedWorkflows = suggestWorkflowNames(
        name,
        workflowEntries.map(entry => entry.workflow)
      )
        .map(candidate => `  - ${candidate}`)
        .join('\n');
      const message = `Workflow '${name}' not found.\n\nDid you mean:\n${suggestedWorkflows || '  (none)'}`;
      throw refused('workflow list', { code: 'unknown_workflow', message }, { beside: { errors } });
    }
    return workflowEntries.filter(entry => entry.workflow.name === workflow.name);
  }

  return workflowEntries;
}

function workflowJsonEntry(
  { workflow: w, parseWarnings, declared }: WorkflowWithSource,
  full: boolean
): WorkflowJsonEntry {
  const description = projectWorkflowDescription(w.description, full);
  const entry: WorkflowJsonEntry = {
    name: w.name,
    description: description.description,
    descriptionTruncated: description.truncated,
  };
  if (declared?.provider !== undefined) entry.provider = declared.provider;
  if (declared?.model !== undefined) entry.model = declared.model;
  if (declared?.effort !== undefined) entry.effort = declared.effort;
  if (w.webSearchMode !== undefined) entry.webSearchMode = w.webSearchMode;
  if (parseWarnings && parseWarnings.length > 0) entry.parseWarnings = [...parseWarnings];
  const message = messageOf(w);
  if (message !== undefined) entry.message = message;
  const deprecated = deprecationOf(w);
  if (deprecated !== undefined) entry.deprecated = deprecated;
  return entry;
}

function printWorkflowEntry(
  { workflow, parseWarnings, declared }: WorkflowWithSource,
  full: boolean
): void {
  const description = projectWorkflowDescription(workflow.description, full);
  console.log(`  ${workflow.name}`);
  console.log(
    `    ${description.description}${description.truncated ? WORKFLOW_DESCRIPTION_TRUNCATION_MARKER : ''}`
  );
  if (declared?.provider) {
    console.log(`    Provider: ${declared.provider}`);
  }
  const message = messageOf(workflow);
  if (message !== undefined) {
    const need = message.required ? 'required' : 'optional';
    console.log(`    Message (${need})${message.description ? `: ${message.description}` : ''}`);
  }
  const deprecated = deprecationOf(workflow);
  if (deprecated !== undefined) console.log(`    Deprecated: ${deprecated}`);
  for (const warning of parseWarnings ?? []) {
    console.log(`    Warning: ${warning}`);
  }
  console.log('');
}

/**
 * List available workflows in the current directory
 */
export async function workflowListCommand(
  cwd: string,
  options: WorkflowListOptions = {}
): Promise<void> {
  if (options.json) await reportUnavailablePlugins();
  const { workflows: workflowEntries, errors } = await loadWorkflows(cwd);
  const listedEntries = selectWorkflowEntries(workflowEntries, errors, options.name);

  if (options.json) {
    const output = {
      // `declared` rather than the expanded workflow: composition collapses these fields
      // onto the nodes and removes them (#1764), so the listing reports what the author
      // wrote. `webSearchMode` is the one that stays on the definition — it has no
      // per-node form to collapse onto.
      workflows: listedEntries.map(entry => workflowJsonEntry(entry, options.full === true)),
      errors: workflowLoadErrorsJson(errors),
    };
    await writeJsonLine(output);
    return;
  }

  console.log(`Discovering workflows in: ${cwd}`);

  if (listedEntries.length === 0 && errors.length === 0) {
    console.log('\nNo workflows found.');
    console.log('Workflows should be in .archon/workflows/ directory.');
    return;
  }

  if (listedEntries.length > 0) {
    console.log(`\nFound ${listedEntries.length} workflow(s):\n`);

    for (const entry of listedEntries) printWorkflowEntry(entry, options.full === true);
  }

  if (errors.length > 0) {
    console.log(`\n${errors.length} workflow(s) failed to load:\n`);
    for (const e of errors) {
      console.log(`  ${e.filename}: ${e.error}`);
    }
    console.log('');
  }
}
