/** The rules and event files the guides publish are ones the engine and its sources accept. */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eventBindingFileSchema, eventSourceFileSchema } from '@archon/core/workflows/event-files';
import { parsePackBindings } from '@archon/workflows/pack-bindings';
import { parseItemAsks } from '@archon/workflows/schemas/item-ask';
import { triggerConfigSchema } from '@archon/workflows/schemas/resource-start';
import {
  githubSourceBinding,
  githubWebhookSourceConfigSchema,
} from '../forge/github/source-config';
import createStandardWebhooks from './standard-webhooks/source-plugin';

function blocks(page: string, language: string): string[] {
  const text = readFileSync(
    join(import.meta.dir, '../../../docs-web/src/content/docs', page),
    'utf8'
  ).replaceAll('\r\n', '\n');
  return [...text.matchAll(new RegExp('```' + language + '\\n([\\s\\S]*?)```', 'g'))].map(
    ([, block = '']) => block
  );
}

/** The complete files among a page's JSON blocks; a fragment starts with a key. */
const files = (page: string): Record<string, unknown>[] =>
  blocks(page, 'json')
    .filter(block => block.startsWith('{'))
    .map(block => JSON.parse(block) as Record<string, unknown>);

test('every trigger file on the triggers page is valid', () => {
  const triggers = files('guides/triggers.md');
  expect(triggers.length).toBeGreaterThan(0);
  for (const trigger of triggers) triggerConfigSchema.parse(trigger);
});

test('every source and binding on the event sources page is valid for its source plugin', async () => {
  const all = files('guides/event-sources.md');
  const sources = all.filter(file => 'module' in file).map(f => eventSourceFileSchema.parse(f));
  expect(sources.map(source => source.module).sort()).toEqual([
    'archon:github',
    'archon:standard-webhooks',
  ]);
  const bound = new Set<string>();
  for (const file of all.filter(entry => !('module' in entry))) {
    const { sourceInstanceId } = file;
    const source = sources.find(entry => entry.sourceInstanceId === sourceInstanceId);
    if (source === undefined) {
      triggerConfigSchema.parse(file); // The polling recipe's fire-only rule.
      continue;
    }
    bound.add(source.module);
    const { binding, settings } = eventBindingFileSchema.parse(file);
    if (source.module === 'archon:github') {
      githubWebhookSourceConfigSchema.parse(source.config);
      expect(githubSourceBinding({ binding, settings })).toHaveProperty('binding');
      continue;
    }
    const plugin = await createStandardWebhooks({
      sourceInstanceId: source.sourceInstanceId,
      config: source.config,
      bindings: [{ binding, settings }],
      observingOnly: true,
    });
    expect(plugin.bindings).toEqual([expect.not.objectContaining({ refused: expect.anything() })]);
  }
  expect(bound.size).toBe(sources.length);
});

test('every pack binding on the pages about stages and asks is valid', () => {
  const declared = ['guides/items-and-stages.md', 'guides/asks.md']
    .flatMap(page => blocks(page, 'yaml'))
    .map(block => Bun.YAML.parse(block) as Record<string, unknown>)
    .map(block => (block.bindings ?? block) as Record<string, unknown>)
    .filter(block => Object.values(block).every(value => Object(value).workflow !== undefined));
  expect(declared.length).toBeGreaterThan(0);
  for (const bindings of declared)
    parsePackBindings(bindings, message => {
      throw new Error(message);
    });
});

test('the asks a shell stage prints on the asks page are valid', () => {
  const printed = files('guides/asks.md').filter(output => 'asks' in output);
  expect(printed).toHaveLength(1);
  for (const { asks } of printed) expect(parseItemAsks(asks)).toHaveProperty('asks');
});
