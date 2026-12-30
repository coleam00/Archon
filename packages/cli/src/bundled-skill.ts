/**
 * Bun text imports embed the skill in compiled CLIs. `commands/skill.test.ts`
 * verifies that the exported map covers every file in the shipped skill directory.
 */
import authoring from '../../../.claude/skills/archon-cli/authoring.md' with { type: 'text' };
import core from '../../../.claude/skills/archon-cli/SKILL.md' with { type: 'text' };

/**
 * Bundled archon-cli skill files - path relative to .claude/skills/archon-cli/ -> content.
 */
export const BUNDLED_SKILL_FILES: Record<string, string> = {
  'SKILL.md': core,
  'authoring.md': authoring,
};
