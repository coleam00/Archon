// @archon-test-isolated
// @archon-test-scheduled
// Each of five processes starts the CLI at least twice, which takes several seconds, and only
// separate processes prove that their changes all arrive.
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scriptApiPreloadSource } from '@archon/workflows/script-api';
import { CliTestScope } from '../test-support/cli-test-scope';

const cli = join(import.meta.dir, '..', 'cli.ts');
const WRITERS = 5;

// Each process appends one value to the same document with `state.update` from `archon:script`,
// through the real CLI. The document does not exist before, so creating it is raced too.
test('five concurrent state.update calls all arrive on SQLite', async () => {
  const scope = new CliTestScope(await mkdtemp(join(tmpdir(), 'state-update-race-')));
  try {
    const project = join(scope.root, 'project');
    await mkdir(project);
    const preload = join(scope.root, 'archon-script.preload.ts');
    const script = join(scope.root, 'append.ts');
    await writeFile(preload, scriptApiPreloadSource);
    await writeFile(
      script,
      `import { state } from 'archon:script';
state.update('race/ledger', (seen: string[] | null) => [...(seen ?? []), process.argv[2]!]);
`
    );
    const env = {
      ...process.env,
      ARCHON_HOME: join(scope.root, 'home'),
      ARCHON_CLI_COMMAND: JSON.stringify([process.execPath, cli]),
      ARCHON_TELEMETRY_DISABLED: '1',
      DATABASE_URL: '',
      WORKFLOW_ID: '',
      ARCHON_NODE_EXECUTION: '',
    };
    const added = await scope.run(
      [process.execPath, cli, 'project', 'add', '--path', project, '--folder', '--name', 'project'],
      project,
      env
    );
    expect(added.code, added.output + added.error).toBe(0);

    const writers = Array.from({ length: WRITERS }, (_, index) => String(index));
    const results = await Promise.all(
      writers.map(writer =>
        scope.run([process.execPath, '--preload', preload, script, writer], project, env)
      )
    );
    expect(results.map(({ code, error }) => (code === 0 ? '' : error))).toEqual(
      writers.map(() => '')
    );

    const read = await scope.run(
      [process.execPath, cli, 'state', 'get', 'race/ledger'],
      project,
      env
    );
    expect(read.code, read.output + read.error).toBe(0);
    const document = JSON.parse(read.output) as { revision: number; value: string[] };
    expect(document.revision).toBe(WRITERS);
    expect(document.value.sort()).toEqual([...writers].sort());
  } finally {
    await scope.close();
  }
}, 300_000);
