export interface UserControlledVariableContext {
  userMessage: string;
  loopPrevOutput?: string;
}

interface UserControlledVariableGroup {
  readonly names: readonly string[];
  readonly source: keyof UserControlledVariableContext;
}

export const USER_CONTROLLED_VARIABLES = [
  { names: ['USER_MESSAGE', 'ARGUMENTS'], source: 'userMessage' },
  // Delivered to a shell's environment only: a prompt reads `$LOOP_PREV.<id>.output`.
  { names: ['LOOP_PREV_OUTPUT'], source: 'loopPrevOutput' },
] as const satisfies readonly UserControlledVariableGroup[];
