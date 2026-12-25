import { describe, expect, it } from 'bun:test';
import { resolve } from 'node:path';
import { archonCliInvocation } from '@archon/paths/cli-command';
import { timerConfigPath, timerProgramArguments } from './timer-job';

describe('timer job command line', () => {
  it('reads back the config path a job was written with', () => {
    const path = resolve('/bindings/a timer.json');
    expect(timerConfigPath(timerProgramArguments(path))).toBe(path);
  });

  // The job starts in the project's directory, whose .env Bun would otherwise load.
  it('starts the CLI as every other launch of this install does', () => {
    const [, ...entry] = archonCliInvocation();
    expect(entry).toContain('--no-env-file');
    expect(timerProgramArguments('/timer.json').slice(1, 1 + entry.length)).toEqual(entry);
  });
});
