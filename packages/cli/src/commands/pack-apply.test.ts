import { describe, expect, it } from 'bun:test';
import { planApply, type DesiredTriggerFile, type RegisteredTriggerFile } from './pack-apply';

const scope = { key: 'fixture', repository: 'git.example.com/acme/widgets' };
const own = (binding: string, version?: string) => ({
  ...scope,
  binding,
  ...(version === undefined ? {} : { version }),
});

function desired(name: string, document: unknown): DesiredTriggerFile {
  return { name, path: `/out/${name}`, document };
}

function registered(name: string, value: unknown): RegisteredTriggerFile {
  const pack = (value as { pack?: RegisteredTriggerFile['pack'] } | undefined)?.pack;
  return { name, file: `/triggers/${name}`, value, pack };
}

describe('planApply', () => {
  it('leaves a file whose only difference is the pack version, and replaces one whose binding changed', () => {
    const plan = planApply(
      [
        desired('a.json', { on: 1, pack: own('a', 'new') }),
        desired('b.json', { on: 2, pack: own('b', 'new') }),
      ],
      [
        registered('a.json', { pack: own('a', 'old'), on: 1 }),
        registered('b.json', { on: 1, pack: own('b', 'old') }),
      ],
      scope,
      false
    );
    expect(plan.unchanged.map(item => item.name)).toEqual(['a.json']);
    expect(plan.replace.map(item => item.name)).toEqual(['b.json']);
  });

  it("removes and replaces its own files even when they no longer validate, and never another pack's or a hand-written one", () => {
    const plan = planApply(
      [desired('kept.json', { on: 1, pack: own('kept') })],
      [
        registered('kept.json', { pack: own('kept'), on: 'broken' }),
        registered('dropped.json', { pack: own('dropped'), binding: 'not valid' }),
        registered('other-repo.json', { pack: { ...own('x'), repository: 'elsewhere' } }),
        registered('hand.json', { on: 1 }),
        registered('not-json.json', undefined),
      ],
      scope,
      false
    );
    expect(plan.replace.map(item => item.name)).toEqual(['kept.json']);
    expect(plan.remove.map(file => file.name)).toEqual(['dropped.json']);
    expect(plan.refused).toEqual([]);
  });

  it("refuses another pack's file at a path it writes, even with --force", () => {
    const plan = planApply(
      [desired('a.json', { pack: own('a') })],
      [registered('a.json', { pack: { ...own('a'), key: 'other' } })],
      scope,
      true
    );
    expect(plan.refused).toEqual([
      expect.stringContaining("belongs to pack 'other' for git.example.com/acme/widgets"),
    ]);
  });
});
