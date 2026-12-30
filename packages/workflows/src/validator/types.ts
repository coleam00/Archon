import type { WorkflowSource } from '../schemas';
import type { UserAiPrefsError, UserAiPrefsLayer } from '../base-ai-profile';
import type { RawAliasesConfig, RawTiersConfig } from '../model-validation';

/** A single validation issue with actionable hint */
export interface ValidationIssue {
  /** `info` tells the author a fact that may need no action; it is not counted as a warning. */
  level: 'error' | 'warning' | 'info';
  code?: 'shell_output_ref';
  nodeId?: string;
  field: string;
  message: string;
  hint?: string;
  suggestions?: string[];
}

/** Result of validating a single workflow (Level 3) */
export interface WorkflowValidationResult {
  workflowName: string;
  filename?: string;
  valid: boolean;
  issues: ValidationIssue[];
}

/** Create a WorkflowValidationResult with `valid` derived from issues */
export function makeWorkflowResult(
  workflowName: string,
  issues: ValidationIssue[],
  filename?: string
): WorkflowValidationResult {
  return {
    workflowName,
    ...(filename !== undefined && { filename }),
    valid: issues.every(i => i.level !== 'error'),
    issues,
  };
}

/** Result of validating a single command */
export interface CommandValidationResult {
  commandName: string;
  valid: boolean;
  issues: ValidationIssue[];
}

/** Config subset for validation (avoids WorkflowDeps dependency) */
export interface ValidationConfig {
  loadDefaultCommands?: boolean;
  commandFolder?: string;
  /**
   * Where the workflow's commands and scripts are read, when that is not `cwd`: an explicit
   * `--workflow-source`. MCP configs and skills still resolve from `cwd`, the project a run
   * executes in.
   */
  sourceRoot?: string;
  workflowSource?: WorkflowSource;
  assistant?: string;
  aliases?: RawAliasesConfig;
  tiers?: RawTiersConfig;
  /** The validating user's stored preferences, or why they could not be used. */
  userAiPrefs?: UserAiPrefsLayer | UserAiPrefsError;
  /** Install-level provider defaults, keyed by provider id. */
  assistants?: Record<string, Record<string, unknown>>;
  /** The run environment, for provider skill roots named by an environment variable. */
  env?: Record<string, string>;
}

/** Result of validating a single script */
export interface ScriptValidationResult {
  scriptName: string;
  valid: boolean;
  issues: ValidationIssue[];
}
