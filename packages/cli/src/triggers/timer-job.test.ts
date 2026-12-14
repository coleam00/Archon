import { describe, expect, it } from 'bun:test';
import { resolve } from 'node:path';
import { timerConfigPath, timerProgramArguments } from './timer-job';

describe('timer job command line', () => {
  it('reads back the config path a job was written with', () => {
    const path = resolve('/bindings/a timer.json');
    expect(timerConfigPath(timerProgramArguments(path))).toBe(path);
  });
});
