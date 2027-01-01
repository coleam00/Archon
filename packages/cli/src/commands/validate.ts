/**
 * CLI commands for `archon validate workflows` and `archon validate commands`.
 *
 * Thin layer over the workflow check core shares with the `workflowValidate` operation
 * (`checkWorkflows`) and the @archon/workflows command and script validator: formats output.
 */

import { loadConfig } from '@archon/core';
import { checkWorkflows, type WorkflowCheck } from '@archon/core/workflows/validate/check';
import type { WorkflowCheckReport } from '@archon/workflows/schemas/validation-result';
import {
  validateCommand,
  validateScript,
  discoverAvailableCommands,
  discoverAvailableScripts,
} from '@archon/workflows/validator';
import type {
  ValidationIssue,
  WorkflowValidationResult,
  ScriptValidationResult,
  CommandValidationResult,
} from '@archon/workflows/validator';
import { liveSourceRoots, workflowSourceConfigFrom } from '@archon/workflows/workflow-source';
import type { PlainExit } from '../utils/exit-codes';
import { type CommandRefused, refused } from '../utils/print-refusal';
import { writeStdout } from '../utils/stdout';
import type { ValidationInstall } from '../utils/validation-install';
import { discoverInstalledForgePlugins } from './forge';

// =============================================================================
// Output formatting
// =============================================================================

function formatIssue(issue: ValidationIssue, indent = '    '): string {
  const prefix = issue.level.toUpperCase();
  const nodeStr = issue.nodeId ? ` Node '${issue.nodeId}':` : '';
  let line = `${indent}${prefix} [${issue.field}]${nodeStr} ${issue.message}`;
  if (issue.hint) {
    line += `\n${indent}  ${issue.hint}`;
  }
  return line;
}

function formatValidationResult(displayName: string, issues: ValidationIssue[]): string {
  const hasErrors = issues.some(i => i.level === 'error');
  const hasWarnings = issues.some(i => i.level === 'warning');
  const statusLabel = hasErrors ? 'ERRORS' : hasWarnings ? 'WARNINGS' : 'ok';

  let output = `  ${displayName.padEnd(40, ' ')} ${statusLabel}`;
  for (const issue of issues) {
    output += '\n' + formatIssue(issue);
  }
  return output;
}

/** A load error is shown with its file, so the reader knows which file to fix. */
function formatWorkflowResult(result: WorkflowValidationResult): string {
  const displayName = result.filename
    ? `${result.workflowName} (${result.filename})`
    : result.workflowName;
  return formatValidationResult(displayName, result.issues);
}

// =============================================================================
// Workflow validation command
// =============================================================================

/**
 * Validate one workflow by name, or without a name the project's and the Archon home's own;
 * `all` adds the bundled and installed ones (`checkWorkflows`).
 * Returns exit code: 0 = all valid, 1 = errors found.
 *
 * `pluginRoot` is the directory whose `archon-plugin.json` is checked: the directory
 * the operator ran from, before `cwd` was resolved to the project root, so a plugin in
 * a repository subdirectory is checked too. `source` is an explicit `--workflow-source`.
 */
export async function validateWorkflowsCommand(
  cwd: string,
  name?: string,
  json?: boolean,
  forgeTrustedEnv: NodeJS.ProcessEnv = process.env,
  pluginRoot: string = cwd,
  source?: string,
  { userAiPrefs, projectOf }: ValidationInstall = { projectOf: async () => null },
  all = false
): Promise<PlainExit> {
  const check = await checkWorkflows(
    { cwd, pluginRoot, source },
    { name, all },
    {
      loadConfig,
      projectOf,
      userAiPrefs,
      discoverForgePlugins: () => discoverInstalledForgePlugins(forgeTrustedEnv),
    }
  );
  if (check.kind !== 'checked') throw checkRefused(check, name, source);
  const { report } = check;
  if (json) {
    await writeStdout(
      `${JSON.stringify({ ...(source === undefined ? {} : { source }), ...report })}\n`
    );
  } else {
    console.log(
      workflowReportText(
        source === undefined
          ? `Validating workflows in ${cwd}`
          : `Validating workflows from --workflow-source ${source} (project ${cwd})`,
        report,
        'Name one to check it, or pass --all.'
      )
    );
  }
  return report.summary.errors > 0 ? 1 : 0;
}

/** The refusal of a check that had nothing to report. */
function checkRefused(
  check: Exclude<WorkflowCheck, { kind: 'checked' }>,
  name: string | undefined,
  source: string | undefined
): CommandRefused {
  if (check.kind === 'no_workflows')
    return refused(
      'validate workflows',
      {
        code: 'no_workflows',
        message: `no workflows found in --workflow-source ${String(source)}`,
      },
      { beside: { source } }
    );
  const { suggestions, available } = check;
  const message = `Workflow '${String(name)}' not found${source === undefined ? '' : ` in --workflow-source ${source}`}.`;
  const refusal = { code: 'unknown_workflow' as const, message, suggestions, available };
  return refused('validate workflows', refusal, { text: unknownWorkflowText(refusal) });
}

/** A name that matches no workflow, with the names that do. */
export function unknownWorkflowText({
  message,
  suggestions,
  available,
}: {
  message: string;
  suggestions: readonly string[];
  available: readonly string[];
}): string {
  return [
    message,
    ...(suggestions.length > 0
      ? [`Did you mean: ${suggestions.map(s => `'${s}'`).join(', ')}?`]
      : []),
    `Available workflows: ${available.join(', ')}`,
  ].join('\n');
}

/** A check's report as text. `uncheckedHint` says how to check the workflows it left out. */
export function workflowReportText(
  title: string,
  { results, summary }: WorkflowCheckReport,
  uncheckedHint: string
): string {
  const { valid, errors, warnings, unchecked } = summary;
  return [
    `\n${title}`,
    '',
    ...results.map(formatWorkflowResult),
    `\nResults: ${valid} valid, ${errors} with errors${warnings > 0 ? `, ${warnings} with warnings` : ''}`,
    ...(unchecked > 0
      ? [
          `Not checked: ${unchecked} bundled or installed workflow${unchecked === 1 ? '' : 's'}. ${uncheckedHint}`,
        ]
      : []),
  ].join('\n');
}

// =============================================================================
// Command and script validation command
// =============================================================================

function formatScriptResult(result: ScriptValidationResult): string {
  return formatValidationResult(`[script] ${result.scriptName}`, result.issues);
}

/**
 * Validate one named command, or all commands and the scripts in .archon/scripts/.
 * Returns exit code: 0 = all valid, 1 = errors found.
 */
export async function validateCommandsCommand(
  cwd: string,
  name?: string,
  jsonOutput?: boolean
): Promise<PlainExit> {
  const config = await loadConfig(cwd);
  const roots = liveSourceRoots(cwd, workflowSourceConfigFrom(config));

  if (name) {
    const result = await validateCommand(name, roots);
    if (jsonOutput) await writeStdout(`${JSON.stringify(result)}\n`);
    else printCommandResult(result, '\n  ');
    return result.valid ? 0 : 1;
  }

  const allCommands = await discoverAvailableCommands(roots);
  const commandResults = await Promise.all(allCommands.map(cmd => validateCommand(cmd, roots)));

  const allScripts = await discoverAvailableScripts(cwd);
  const host = { cwd, envVars: config.envVars };
  const scriptResults = await Promise.all(allScripts.map(s => validateScript(s.name, cwd, host)));

  const totalCommandErrors = commandResults.filter(r => !r.valid).length;
  const totalScriptErrors = scriptResults.filter(r => !r.valid).length;
  const totalErrors = totalCommandErrors + totalScriptErrors;

  await writeCommandResults(cwd, commandResults, scriptResults, totalErrors, jsonOutput);

  return totalErrors > 0 ? 1 : 0;
}

function printCommandResult(result: CommandValidationResult, prefix = '  '): void {
  const statusLabel = result.valid ? 'ok' : 'ERRORS';
  console.log(`${prefix}${result.commandName.padEnd(40, ' ')} ${statusLabel}`);
  for (const issue of result.issues) {
    console.log(formatIssue(issue));
  }
}

async function writeCommandResults(
  cwd: string,
  commandResults: CommandValidationResult[],
  scriptResults: ScriptValidationResult[],
  totalErrors: number,
  jsonOutput: boolean | undefined
): Promise<void> {
  if (jsonOutput) {
    await writeStdout(
      `${JSON.stringify({
        results: commandResults,
        scripts: scriptResults,
        summary: {
          total: commandResults.length + scriptResults.length,
          valid: commandResults.length + scriptResults.length - totalErrors,
          errors: totalErrors,
        },
      })}\n`
    );
  } else {
    if (commandResults.length === 0 && scriptResults.length === 0) {
      console.log('\nNo commands or scripts found.');
      return;
    }

    console.log(`\nValidating commands and scripts in ${cwd}\n`);
    for (const result of commandResults) {
      printCommandResult(result);
    }
    for (const result of scriptResults) {
      console.log(formatScriptResult(result));
    }
    console.log(
      `\nResults: ${commandResults.length + scriptResults.length - totalErrors} valid, ${totalErrors} with errors`
    );
  }
}
