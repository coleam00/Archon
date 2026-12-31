// @archon-test-isolated
import { describe, expect, it, mock } from 'bun:test';

const commandName = '__archon_pack__bundled:test-pack:test-flow::blank';

mock.module('./defaults/bundled-defaults', () => ({
  BUNDLED_COMMANDS: { [commandName]: '   \n' },
  isBinaryBuild: () => true,
}));

import { loadCommandPrompt } from './load-command-prompt';
import { DEFAULT_WORKFLOW_SOURCE_CONFIG, liveSourceRoots } from './workflow-source';

describe('loadCommandPrompt — bundled packaged commands', () => {
  it('reports whitespace-only embedded commands as empty files', async () => {
    const result = await loadCommandPrompt(
      liveSourceRoots('/repo', DEFAULT_WORKFLOW_SOURCE_CONFIG),
      commandName
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.reason).toBe('empty_file');
  });
});
