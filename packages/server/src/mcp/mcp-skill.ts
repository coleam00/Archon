/**
 * The `archon-attention` skill over MCP, through the skills extension
 * (`io.modelcontextprotocol/skills`). Its files are core's `attentionSkillFiles()`, the one
 * source the CLI export and the archive also read.
 *
 * The map is served through a `SkillSource` rather than `SkillCatalog`: the catalog lists only
 * `SKILL.md` in `resources/list`, and a client that shows the skill only as resources (Claude
 * Code does) would not find the references. `listResources` lists every file.
 */
import type { Resource } from '@modelcontextprotocol/server';
import { type Skill, skillEntry, SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { ATTENTION_SKILL_NAME, attentionSkillFiles } from '@archon/core/operations/attention-skill';

/** The URI of a file of the skill, by its path under the skill's folder. */
function skillFileUri(path: string): string {
  return `skill://${ATTENTION_SKILL_NAME}/${path}`;
}

async function buildSkill(): Promise<SkillsExtension> {
  const files = attentionSkillFiles();
  // Validates the frontmatter and computes each file's digest and size.
  const entry: Skill = await skillEntry(
    ATTENTION_SKILL_NAME,
    Object.fromEntries([...files].map(([path, { text }]) => [path, text]))
  );
  if (entry.uri !== skillFileUri('SKILL.md'))
    throw new Error(`The skill entry is at ${entry.uri}, not ${skillFileUri('SKILL.md')}.`);
  const byUri = new Map([...files].map(([path, file]) => [skillFileUri(path), { path, ...file }]));
  const mimeType = 'text/markdown';
  return new SkillsExtension({
    strict: true,
    source: {
      list: async () => ({ skills: [entry] }),
      get: async uri => (uri === entry.uri ? entry : undefined),
      read: async uri => {
        const file = byUri.get(uri);
        return file === undefined ? undefined : { text: file.text, mimeType };
      },
      listResources: async (): Promise<Resource[]> =>
        [...byUri].map(([uri, { path, text, description }]) => ({
          uri,
          name: path,
          description,
          mimeType,
          size: Buffer.byteLength(text),
        })),
    },
  });
}

let built: Promise<SkillsExtension> | undefined;

/**
 * The skill, built once. `strict`: a skill the extension would only warn about is an error,
 * so a broken bundled skill fails every MCP request rather than serving half a skill.
 */
export function mcpSkill(): Promise<SkillsExtension> {
  built ??= buildSkill();
  return built;
}
