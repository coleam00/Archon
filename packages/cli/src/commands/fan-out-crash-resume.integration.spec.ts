// @archon-test-isolated
/**
 * A run whose process is killed in the middle of a fan-out is continued by the resume that
 * attention prints: finished items are kept, interrupted ones run again, and the rest start.
 * The owner is a real process and it is really killed, because what decides the resume is
 * whether that process still exists.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processHasExited } from '@archon/paths/test-utils';
import { readArchonDb } from '../test-support/archon-db';
import { CliTestScope } from '../test-support/cli-test-scope';

const CLI_ENTRY = join(import.meta.dir, '..', 'cli.ts');
const scopes: CliTestScope[] = [];
// After both tests, not after each: they run at the same time.
afterAll(async () => {
  for (const scope of scopes) await scope.close();
});

async function until<T>(what: string, read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

interface RunRow {
  id: string;
  workflow_name: string;
  status: string;
  metadata: string;
}

// Windows ends a node's processes another way; the rule under test does not depend on it.
describe.skipIf(process.platform === 'win32')('a run killed in the middle of a fan-out', () => {
  test.concurrent.each(['include', 'workflow'] as const)(
    'with %s: items completes after one resume and runs no finished item again',
    async kind => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), `archon-fan-crash-${kind}-`)));
      const scope = new CliTestScope(root);
      scopes.push(scope);
      const [project, home, crashed, ran] = ['project', 'home', 'crashed', 'ran'].map(name =>
        join(root, name)
      ) as [string, string, string, string];
      const workflows = join(project, '.archon', 'workflows');
      mkdirSync(workflows, { recursive: true });
      mkdirSync(home);
      // `a` finishes; every other item blocks until the crash has happened.
      writeFileSync(
        join(workflows, 'item.yaml'),
        `name: item
description: One item of the list.
mutates_checkout: false
inputs:
  item: { required: true }
nodes:
  - id: work
    bash: |
      echo "$INPUTS_ITEM" >> '${ran}'
      if [ "$INPUTS_ITEM" != a ] && [ ! -f '${crashed}' ]; then
        echo $$ > '${root}'/"$INPUTS_ITEM.pid"
        exec sleep 120
      fi
      echo "done-$INPUTS_ITEM"
`
      );
      writeFileSync(
        join(workflows, 'list.yaml'),
        `name: list
description: Runs every item.
mutates_checkout: false
nodes:
  - id: each
    ${kind}: item
    fan_out:
      items: '["a","b","c","d"]'
      as: item
      max_parallel: 2
      join: all_success
`
      );
      const env = {
        ...process.env,
        ARCHON_HOME: home,
        ARCHON_TELEMETRY_DISABLED: '1',
        ARCHON_USER_ID: 'operator',
        DATABASE_URL: '',
        WORKFLOW_ID: '',
        ARCHON_NODE_EXECUTION: '',
      };
      const cli = async (...args: string[]): Promise<string> => {
        const { code, output, error } = await scope.run(
          [process.execPath, CLI_ENTRY, ...args],
          project,
          env
        );
        expect(code, output + error).toBe(0);
        return output + error;
      };
      const rows = (workflow: string): RunRow[] =>
        readArchonDb(home, db =>
          db
            .query<RunRow, [string]>(
              'SELECT id, workflow_name, status, metadata FROM remote_agent_workflow_runs WHERE workflow_name = ? ORDER BY id'
            )
            .all(workflow)
        );
      const list = (): RunRow => {
        const [run] = rows('list');
        if (run === undefined) throw new Error('the list run was not recorded');
        return run;
      };

      await cli('project', 'add', '--path', project, '--name', 'project', '--folder');
      await cli(
        ...['workflow', 'run', '--workflow', 'list', '--project', 'project'],
        ...['--no-worktree', '--no-follow']
      );
      const pidOf = (item: string) => (): number | undefined => {
        try {
          return Number(readFileSync(join(root, `${item}.pid`), 'utf8')) || undefined;
        } catch {
          return undefined; // The item has not started yet.
        }
      };
      const items = [
        await until('item b to start', pidOf('b')),
        await until('item c to start', pidOf('c')),
      ];
      const { id, metadata } = list();
      const { execution_owner: owner } = JSON.parse(metadata) as {
        execution_owner: { pid: number };
      };
      for (const pid of [owner.pid, ...items]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          // Once its owner is gone an item can end by itself before this kill.
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
        await until(`process ${String(pid)} to exit`, () => processHasExited(pid) || undefined);
      }
      writeFileSync(crashed, '');
      expect(list().status).toBe('running');
      const before = rows('item').map(run => run.id);

      expect(await cli('workflow', 'attention', '--all')).toContain(
        `archon workflow resume --run ${id}`
      );
      await cli('workflow', 'resume', '--run', id);
      const ended = await until('the resumed run to end', () => {
        const run = list();
        return run.status === 'running' ? undefined : run;
      });

      expect(ended.status, ended.metadata).toBe('completed');
      expect(readFileSync(ran, 'utf8').trim().split('\n').sort()).toEqual([
        'a',
        'b',
        'b',
        'c',
        'c',
        'd',
      ]);
      // Interrupted sub-runs continued in their own rows; only `d` got a new one.
      const after = rows('item');
      expect(after).toHaveLength(kind === 'workflow' ? 4 : 0);
      expect(after.every(run => run.status === 'completed')).toBe(true);
      expect(after.map(run => run.id)).toEqual(expect.arrayContaining(before));
      expect(await cli('workflow', 'attention', '--all')).not.toContain(id);
    },
    180_000
  );
});
