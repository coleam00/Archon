import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KNOWN_DAG_NODE_KEYS } from './dag-node';
import {
  KNOWN_WORKFLOW_KEYS,
  workflowInputSpecSchema,
  workflowResultContractSchema,
} from './workflow';

const page = readFileSync(
  join(import.meta.dir, '../../../docs-web/src/content/docs/reference/workflow-language.md'),
  'utf8'
).replaceAll('\r\n', '\n'); // `* text=auto` checks the page out with CRLF on Windows

/** The keys named in the first column of the tables between two headings. */
function tableKeys(from: string, to: string): Set<string> {
  const start = page.indexOf(`\n${from}\n`);
  const end = page.indexOf(`\n${to}\n`, start);
  if (start === -1 || end === -1) throw new Error(`No section from '${from}' to '${to}'`);
  const cells = page.slice(start, end).matchAll(/^\| (`[^|]+) \|/gm);
  return new Set([...cells].flatMap(([, cell]) => [...cell.matchAll(/`(\w+)`/g)].map(m => m[1])));
}

const sorted = (keys: Iterable<string>): string[] => [...keys].sort();

test('the workflow field table names exactly the keys a workflow accepts', () => {
  expect(sorted(tableKeys('## Workflow fields', '## Node kinds'))).toEqual(
    sorted(KNOWN_WORKFLOW_KEYS)
  );
});

test('the node tables name exactly the keys a node accepts', () => {
  expect(sorted(tableKeys('## Node kinds', '## Keys that are wrong'))).toEqual(
    sorted(KNOWN_DAG_NODE_KEYS)
  );
});

test('the inputs table and the returns form name exactly the keys each accepts', () => {
  expect(sorted(tableKeys('## Inputs and returns', '## Providers and models'))).toEqual(
    sorted(Object.keys(workflowInputSpecSchema.shape))
  );
  const form = /from it: `\{ ([^}]+) \}`/.exec(page)?.[1];
  expect(sorted(form?.split(', ') ?? [])).toEqual(
    sorted(['node', ...Object.keys(workflowResultContractSchema.shape)])
  );
});
