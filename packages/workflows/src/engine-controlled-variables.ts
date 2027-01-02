/**
 * The variables the engine alone sets. User and model text is `USER_CONTROLLED_VARIABLES`.
 * `substituteWorkflowVariables` documents each.
 */
export const ENGINE_CONTROLLED_VARIABLES = [
  'WORKFLOW_ID',
  'ARTIFACTS_DIR',
  'STATE_DIR',
  'ADOPTED_RUN_DIR',
  'PACK_DIR',
  'NODE_SCRATCH_DIR',
  'TYPED_ARTIFACTS_FILE',
  'NODE_OUTCOMES_FILE',
  'BASE_BRANCH',
  'RUN_START_COMMIT',
  'DOCS_DIR',
] as const;
export type EngineControlledVariable = (typeof ENGINE_CONTROLLED_VARIABLES)[number];

/** `$<name>` of any of them, capturing the name. Text that follows it is not part of it. */
export const ENGINE_VARIABLE_REF_SOURCE = `\\$(${ENGINE_CONTROLLED_VARIABLES.join('|')})`;
