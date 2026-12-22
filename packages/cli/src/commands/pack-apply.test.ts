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

  it('replaces a file whose array entry differs in its own pack version, which is not provenance', () => {
    const plan = planApply(
      [
        desired('a.json', {
          on: 1,
          stages: [{ name: 'plan', pack: { key: 'inner', version: 'new' } }],
          pack: own('a'),
        }),
      ],
      [
        registered('a.json', {
          on: 1,
          stages: [{ name: 'plan', pack: { key: 'inner', version: 'old' } }],
          pack: own('a'),
        }),
      ],
      scope,
      false
    );
    expect(plan.replace.map(item => item.name)).toEqual(['a.json']);
    expect(plan.unchanged).toEqual([]);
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

  describe('an event file in the format before pack', () => {
    const binding = {
      bindingId: 'opened',
      match: { kind: 'issue.lifecycle', actions: ['opened'] },
      launch: { workflow: 'w', inputs: { stage: 'plan' } },
    };
    const envelope = { version: 1, pack: own('opened'), binding };
    // The same name on both sides: only the content decides.
    const run = (value: unknown, force: boolean) =>
      planApply([desired('e.json', envelope)], [registered('e.json', value)], scope, force);

    it("is rewritten without --force when its binding equals the pack's, whatever the key order", () => {
      const reordered = {
        launch: { inputs: { stage: 'plan' }, workflow: 'w' },
        match: { actions: ['opened'], kind: 'issue.lifecycle' },
        bindingId: 'opened',
      };
      for (const force of [false, true]) {
        const plan = run(reordered, force);
        expect(plan.rewrite.map(item => item.name)).toEqual(['e.json']);
        expect(plan.takeOver).toEqual([]);
        expect(plan.refused).toEqual([]);
      }
    });

    it('is refused when a field differs, naming the field, and taken over only with --force', () => {
      const edited = { ...binding, launch: { ...binding.launch, inputs: { stage: 'build' } } };
      const refused = run(edited, false);
      expect(refused.rewrite).toEqual([]);
      expect(refused.refused).toEqual([
        expect.stringContaining(
          'differs from the binding the pack writes there in launch.inputs.stage.'
        ),
      ]);
      const forced = run(edited, true);
      expect(forced.takeOver.map(item => item.name)).toEqual(['e.json']);
      expect(forced.refused).toEqual([]);
    });

    it("counts a hand-written file at a trigger config's path as written by hand", () => {
      const config = { sourceInstanceId: 'archon', binding, pack: own('opened') };
      const { pack: _, ...hand } = config;
      const plan = planApply(
        [desired('t.json', config)],
        [registered('t.json', hand)],
        scope,
        false
      );
      expect(plan.rewrite).toEqual([]);
      expect(plan.refused).toEqual([expect.stringContaining('counts as written by hand')]);
    });
  });

  describe('a trigger file in the format before pack', () => {
    const binding = {
      bindingId: 'after-plan',
      bindingRevision: null,
      hostId: 'host-1',
      resource: 'fixture:repo:build',
      overlap: 'queue',
      launch: { workflowName: 'build', inputs: {}, isolation: { kind: 'in-place' } },
    };
    const documentOf = (on: Record<string, unknown>) => ({
      version: 1,
      sourceInstanceId: 'after-plan',
      binding,
      on,
      pack: own('after-plan'),
    });
    const withoutPack = ({ pack: _pack, ...document }: Record<string, unknown>) => document;
    const run = (document: Record<string, unknown>, value: unknown, force: boolean) =>
      planApply([desired('t.json', document)], [registered('t.json', value)], scope, force);
    const cases: [string, Record<string, unknown>][] = [
      [
        'run-ended',
        {
          runEnded: {
            workflowName: 'plan',
            outcome: 'planned',
            inputs: { issue: { input: 'issue' } },
          },
        },
      ],
      [
        'asks-settled',
        {
          asksSettled: {
            workflowName: 'ask',
            settled: 'answered',
            inputs: { plan: { answers: true } },
          },
        },
      ],
    ];

    it.each(cases)('rewrites a matching %s trigger file without --force', (_kind, on) => {
      const document = documentOf(on);
      const old = withoutPack(document);
      for (const force of [false, true]) {
        const plan = run(document, old, force);
        expect(plan.rewrite.map(item => item.name)).toEqual(['t.json']);
        expect(plan.takeOver).toEqual([]);
        expect(plan.refused).toEqual([]);
      }
    });

    it('names the fields that differ and takes over only with --force', () => {
      const document = documentOf(cases[0]?.[1] ?? {});
      const old = withoutPack(document);
      const edited = {
        ...old,
        on: {
          runEnded: {
            workflowName: 'plan',
            outcome: 'planned',
            inputs: { plan: { result: '/plan' } },
          },
        },
      };
      const refused = run(document, edited, false);
      expect(refused.rewrite).toEqual([]);
      expect(refused.refused).toEqual([
        expect.stringContaining(
          'differs from the binding the pack writes there in on.runEnded.inputs.issue, on.runEnded.inputs.plan.'
        ),
      ]);
      const forced = run(document, edited, true);
      expect(forced.takeOver.map(item => item.name)).toEqual(['t.json']);
      expect(forced.refused).toEqual([]);
    });

    it('rewrites a timer file from before pack as well', () => {
      const document = {
        version: 1,
        sourceInstanceId: 'sweep',
        binding,
        schedule: { intervalSeconds: 600, runAtLoad: false },
        pack: own('sweep'),
      };
      const plan = run(document, withoutPack(document), false);
      expect(plan.rewrite.map(item => item.name)).toEqual(['t.json']);
      expect(plan.refused).toEqual([]);
    });

    it('refuses a file carrying an own __proto__ key, naming it, rather than rewriting it', () => {
      const document = documentOf(cases[0]?.[1] ?? {});
      // `JSON.parse` makes an own `__proto__` key. Read through the prototype chain it
      // would answer with `Object.prototype`, whose keys are not enumerable, and the file
      // would read as equal to the pack's document.
      const value = JSON.parse(
        JSON.stringify(withoutPack(document)).replace('{', '{"__proto__":{},')
      ) as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(value, '__proto__')).toBe(true);

      const refused = run(document, value, false);
      expect(refused.rewrite).toEqual([]);
      expect(refused.refused).toEqual([
        expect.stringContaining('differs from the binding the pack writes there in __proto__.'),
      ]);
      const forced = run(document, value, true);
      expect(forced.takeOver.map(item => item.name)).toEqual(['t.json']);
      expect(forced.refused).toEqual([]);
    });

    it('refuses a file whose array entry differs in its own pack version, naming the array', () => {
      const document = {
        ...documentOf(cases[0]?.[1] ?? {}),
        binding: {
          ...binding,
          launch: {
            ...binding.launch,
            inputs: { stages: [{ name: 'plan', pack: { key: 'inner', version: 'new' } }] },
          },
        },
      };
      const old = withoutPack(document);
      // Only the `pack.version` inside an array entry differs: the document's own top-level
      // `pack` is absent from both sides, so nothing here is provenance.
      const edited = JSON.parse(JSON.stringify(old)) as Record<string, unknown>;
      const stages = (
        edited.binding as { launch: { inputs: { stages: { pack: { version: string } }[] } } }
      ).launch.inputs.stages[0];
      if (stages === undefined) throw new Error('the fixture lost its stage');
      stages.pack.version = 'hand-written';

      const refused = run(document, edited, false);
      expect(refused.rewrite).toEqual([]);
      expect(refused.refused).toEqual([
        expect.stringContaining(
          'differs from the binding the pack writes there in binding.launch.inputs.stages.'
        ),
      ]);
      const forced = run(document, edited, true);
      expect(forced.takeOver.map(item => item.name)).toEqual(['t.json']);
      expect(forced.refused).toEqual([]);
    });
  });
});
