/**
 * Archon's shared skill roots (`skillSearchRoots`, @archon/paths) and a provider's declared
 * roots (`declaredSkillRoots`, @archon/provider-contract) each decide the user home. Claude
 * node config and workflow validation search both, so the two must agree on that home or a
 * skill one lookup finds is called unreachable by the other. Neither package may import the
 * other; this package depends on both, so the agreement is checked here.
 */
import { afterEach, describe, expect, test } from 'bun:test';

import { projectSkillSearchRoots, skillSearchRoots } from '@archon/paths/skills';
import { declaredSkillRoots } from '@archon/provider-contract';

const CWD = '/repo';
/** The shared roots' user half, declared with no user-directory override. */
const SHARED_USER_ROOTS = { project: [], user: ['.agents/skills', '.claude/skills'] };

function sharedUserRoots(): string[] {
  return skillSearchRoots(CWD).slice(projectSkillSearchRoots(CWD).length);
}

describe('skill-root home conformance', () => {
  const savedHome = process.env.HOME;

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  });

  const cases: [string, () => void][] = [
    ['HOME unset', () => delete process.env.HOME],
    ['HOME empty', () => (process.env.HOME = '')],
    ['HOME staged after launch', () => (process.env.HOME = '/staged/home')],
  ];

  for (const [name, arrange] of cases) {
    test(`${name}: both resolvers use the same user home`, () => {
      arrange();
      expect(declaredSkillRoots(SHARED_USER_ROOTS, CWD)).toEqual(sharedUserRoots());
    });
  }
});
