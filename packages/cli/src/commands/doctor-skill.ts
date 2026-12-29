import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import {
  ARCHON_SKILL_NAME as CURRENT_SKILL_ROOT,
  RETIRED_ARCHON_SKILL_NAMES as RETIRED_SKILL_ROOTS,
} from '@archon/plugin-manifest';
import { projectSkillSearchRoots } from '@archon/paths/skills';
import type { CheckResult } from './doctor-check';

/** Installs the current skill in this project and replaces a retired or changed one. */
const ADD_SKILL = 'archon skill add .';

type LoadBundledSkillFiles = () => Promise<Record<string, string>>;

const loadBundledSkillFiles: LoadBundledSkillFiles = async () =>
  (await import('../bundled-skill')).BUNDLED_SKILL_FILES;

function skillTreeMatches(skillRoot: string, bundledFiles: Record<string, string>): boolean {
  const unmatched = new Set(Object.keys(bundledFiles));
  const pending = [{ absolute: skillRoot, relative: '' }];

  while (pending.length > 0) {
    const directory = pending.pop();
    if (!directory) break;

    for (const entry of readdirSync(directory.absolute, { withFileTypes: true })) {
      const absolute = join(directory.absolute, entry.name);
      const relative = directory.relative ? `${directory.relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        pending.push({ absolute, relative });
      } else if (
        !entry.isFile() ||
        !unmatched.delete(relative) ||
        readFileSync(absolute, 'utf-8') !== bundledFiles[relative]
      ) {
        return false;
      }
    }
  }

  return unmatched.size === 0;
}

interface SkillRootScan {
  retired: string[];
  installedRoots: string[];
  missingRoots: string[];
}

/** Sort each existing skills root by whether it holds retired roots and the current one. */
function scanSkillRoots(skillsRoots: string[]): SkillRootScan {
  const scan: SkillRootScan = { retired: [], installedRoots: [], missingRoots: [] };
  for (const skillsRoot of skillsRoots.filter(root => existsSync(root))) {
    for (const name of RETIRED_SKILL_ROOTS) {
      if (existsSync(join(skillsRoot, name))) scan.retired.push(`${skillsRoot}/${name}`);
    }
    const hasCurrent = existsSync(join(skillsRoot, CURRENT_SKILL_ROOT));
    (hasCurrent ? scan.installedRoots : scan.missingRoots).push(skillsRoot);
  }
  return scan;
}

/**
 * Catch the v0.10.0 skill migration that `archon skill add` performs but
 * upgrades never run: leftover `archon` / `manage-run` roots, or a missing
 * `archon-cli` replacement. Skip when this project has never installed skills.
 */
export async function checkArchonSkill(
  cwd: string = process.cwd(),
  loadFiles: LoadBundledSkillFiles = loadBundledSkillFiles
): Promise<CheckResult> {
  const label = 'Archon skill';
  const { retired, installedRoots, missingRoots } = scanSkillRoots(projectSkillSearchRoots(cwd));

  if (retired.length > 0) {
    return {
      label,
      status: 'fail',
      message: `retired skill root(s) still present. Run \`${ADD_SKILL}\` to replace them with ${CURRENT_SKILL_ROOT}.`,
      fixes: [ADD_SKILL],
    };
  }

  if (missingRoots.length > 0) {
    return {
      label,
      status: 'fail',
      message: `${CURRENT_SKILL_ROOT} is missing from ${missingRoots.join(', ')}. Run \`${ADD_SKILL}\` to install the current skill in this project.`,
      fixes: [ADD_SKILL],
    };
  }

  if (installedRoots.length === 0) {
    return {
      label,
      status: 'skip',
      message: `not installed (run \`${ADD_SKILL}\` if you use Claude Code or Codex skills)`,
      fixes: [ADD_SKILL],
    };
  }

  const bundledFiles = await loadFiles();
  for (const skillsRoot of installedRoots) {
    const currentRoot = join(skillsRoot, CURRENT_SKILL_ROOT);
    if (!skillTreeMatches(currentRoot, bundledFiles)) {
      return {
        label,
        status: 'fail',
        message: `${currentRoot} differs from the skill bundled with this Archon build. Run \`${ADD_SKILL}\` to update it.`,
        fixes: [ADD_SKILL],
      };
    }
  }

  return { label, status: 'pass', message: `${CURRENT_SKILL_ROOT} installed` };
}
