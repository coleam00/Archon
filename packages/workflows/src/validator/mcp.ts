import { readHomeMcpDirectory } from '../compiled-command';
import { resolveNodeMcp } from '../dag/provider-resolution';
import { mcpDeclaration, nodeIgnoresField } from '../schemas';
import type { NodeValidation, ResourceValidation } from './context';
import { reportMissing } from './missing';
import type { ValidationIssue } from './types';

/**
 * The node's MCP config as the run resolves it: a required file that is missing, cannot
 * be read, or that its provider will refuse is an error. An optional declaration the
 * run withholds is not an issue; the run records why. Whether the provider can load MCP
 * at all is `validateProviderCapabilities`'s question.
 */
export async function validateMcp(
  validation: ResourceValidation,
  { node, capabilities }: NodeValidation
): Promise<void> {
  if (!('mcp' in node) || node.mcp === undefined) return;
  // A kind that never loads `mcp` (a loop_group, an exec node) gets the loader's
  // ignored-field warning instead; its file is not the run's to read.
  if (nodeIgnoresField(node, 'mcp')) return;
  // A node whose provider did not resolve is checked as if its provider loads MCP:
  // the file is still the author's to fix, and the provider error is reported already.
  const resolved = await resolveNodeMcp(
    node.mcp,
    { mcp: capabilities?.mcp ?? true },
    validation.cwd,
    readHomeMcpDirectory(node)
  );
  const issue = mcpIssue(resolved);
  if (issue === undefined) return;
  const reported = { nodeId: node.id, field: 'mcp', ...issue };
  if (resolved.kind === 'missing')
    reportMissing(validation, mcpDeclaration(node.mcp)?.path ?? resolved.path, reported);
  else validation.issues.push({ level: 'error', ...reported });
}

function mcpIssue(
  resolved: Awaited<ReturnType<typeof resolveNodeMcp>>
): Pick<ValidationIssue, 'message' | 'hint'> | undefined {
  switch (resolved.kind) {
    case 'none':
    case 'unavailable':
      return undefined;
    case 'missing':
      return {
        message: resolved.diagnostic,
        hint: `Create the file at ${resolved.path} with MCP server definitions (JSON format). Example:\n  {"server-name": {"command": "npx", "args": ["-y", "@package/name"], "env": {}}}`,
      };
    case 'read_error':
      return {
        message: `Failed to read MCP config file '${resolved.path}': ${String(resolved.error)}`,
      };
    case 'load':
      return resolved.invalid === undefined
        ? undefined
        : {
            message: resolved.invalid,
            hint: 'The file must be a JSON object where each key is a server name and each value an object, optionally wrapped as { "mcpServers": { ... } }',
          };
  }
}
