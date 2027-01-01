import { join } from 'path';
import {
  locateSkillNames,
  projectSkillSearchRoots,
  type SettingSource,
} from '@archon/paths/skills';
import { declaredSkillRoots } from '@archon/provider-contract';
import { nodeIgnoresField, skillDeclaration } from '../schemas';
import {
  enabledSkillSearchRoots,
  nodeSkillSources,
  resolveNodeSkills,
} from '../dag/provider-resolution';
import type { NodeValidation, ResourceValidation } from './context';
import { reportMissing } from './missing';

/** Where one node's provider looks for skills, and which of those roots are the project's. */
interface SkillScope {
  discovery: NonNullable<NodeValidation['descriptor']>['skillDiscovery'];
  env: Record<string, string> | undefined;
  sources: readonly SettingSource[] | undefined;
  searchRoots: string[];
  projectRoots: string[];
}

/** Named skills resolve to a skill directory the node's provider loads. */
export async function validateSkills(
  validation: ResourceValidation,
  scope: NodeValidation
): Promise<void> {
  const { node, capabilities } = scope;
  if (!('skills' in node) || !Array.isArray(node.skills)) return;
  // A kind that never loads `skills` (a loop_group, an exec node) gets the loader's
  // ignored-field warning instead; the run never looks its skills up.
  if (nodeIgnoresField(node, 'skills')) return;
  // Only validate filesystem names when the provider actually consumes the
  // YAML list. In particular, Codex's native roots/metadata rules do not
  // match Archon's shared four-root resolver, so accepting a `.claude`
  // match here would falsely imply that Codex can invoke it. A required name
  // on such a provider is `validateProviderCapabilities`'s error.
  if (capabilities?.skills === false) return;
  const skillScope = nodeSkillScope(validation, scope);
  const withheld = new Set(
    resolveNodeSkills(node.skills, true, {
      cwd: validation.cwd,
      discovery: skillScope.discovery,
      env: skillScope.env,
      sources: skillScope.sources,
    }).unavailable.map(entry => entry.name)
  );
  for (const skill of node.skills.map(entry => skillDeclaration(entry))) {
    if (skill.optional && withheld.has(skill.name)) continue;
    await validateSkill(validation, scope, skillScope, skill.name);
  }
}

function nodeSkillScope(
  validation: ResourceValidation,
  { invocation, descriptor, capabilities, node }: NodeValidation
): SkillScope {
  const { cwd, config } = validation;
  const discovery = descriptor?.skillDiscovery;
  const env = config?.env;
  const sources =
    invocation !== undefined && capabilities !== undefined
      ? nodeSkillSources(node, capabilities, config?.assistants?.[invocation.provider])
      : undefined;
  const searchRoots = enabledSkillSearchRoots({ cwd, discovery, env, sources });
  const projectRoots = discovery
    ? declaredSkillRoots(discovery, cwd, { includeUser: false, env })
    : projectSkillSearchRoots(cwd);
  return { discovery, env, sources, searchRoots, projectRoots };
}

async function validateSkill(
  validation: ResourceValidation,
  { node, invocation, descriptor, capabilities }: NodeValidation,
  { discovery, env, searchRoots, projectRoots }: SkillScope,
  skillName: string
): Promise<void> {
  const { cwd, issues } = validation;
  // The provider's own lookup. Without declared roots there is nothing a provider
  // refuses, so a skill found outside the enabled roots stays a warning below.
  const declaredRoots = discovery ? declaredSkillRoots(discovery, cwd, { env }) : [];
  const located = locateSkillNames(cwd, searchRoots, declaredRoots, [skillName]);
  const found = located.found[0];
  if (found !== undefined) {
    if (!projectRoots.some(root => join(root, skillName.trim()) === found.path)) {
      issues.push({
        level: 'warning',
        nodeId: node.id,
        field: 'skills',
        message: `Skill '${skillName}' is available only in a host user directory`,
        hint: 'Execution scope is not known during validation. Container runs may not load host user skills; provider preflight checks availability for the run.',
      });
    }
    return;
  }

  // A provider that declares its skill roots refuses a skill installed only outside the
  // roots it enables. A name that exists nowhere on disk may be a built-in or
  // `plugin:skill` entry the provider resolves itself, so it is a warning.
  const unreachable = discovery !== undefined && located.unreachable.length > 0;

  if (unreachable) {
    const displayName = descriptor?.displayName ?? invocation?.provider;
    reportMissing(validation, skillName, {
      nodeId: node.id,
      field: 'skills',
      message: `${displayName} skill '${skillName}' not found in an enabled skill directory, though it is installed elsewhere`,
      hint: `${displayName} loads skills only from ${declaredRoots.join(', ')}${capabilities?.settingSources ? ', in the scopes settingSources enables' : ''}. A skill is a directory containing SKILL.md`,
    });
    return;
  }
  issues.push({
    level: 'warning',
    nodeId: node.id,
    field: 'skills',
    message: `Skill '${skillName}' not found in ${searchRoots.join(', ') || 'any enabled skill directory'}`,
    hint: `Create ${join(searchRoots[0] ?? '<skill directory>', skillName, 'SKILL.md')} or check the spelling. Names the provider resolves itself, such as built-in or plugin skills, have no directory; a plugin:skill name also needs its plugin under plugins:`,
  });
}
