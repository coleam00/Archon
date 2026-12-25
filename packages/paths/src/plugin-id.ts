/**
 * What a plugin id is: `owner/repo[/path]` on GitHub. The installer, the marketplace and
 * telemetry share this rule. It has no dependencies, so telemetry can apply it at startup.
 */

/** A GitHub owner: the first segment of a plugin id. */
export const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

export function isPluginPathSegment(segment: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(segment) && segment !== '.' && segment !== '..';
}

export function isPluginId(id: string): boolean {
  const [owner = '', repo = '', ...path] = id.split('/');
  return GITHUB_OWNER.test(owner) && [repo, ...path].every(isPluginPathSegment);
}
